const express = require('express')
const app = express()
const http = require('http').createServer(app);
const io = require('socket.io')(http, { maxHttpBufferSize: 16 * 1024 });
const bcrypt = require('bcrypt')
const passport = require('passport')
const session = require('express-session')
const methodOverride = require('method-override')
const path = require('path')
const mysql = require('mysql2');


const DatabaseSessionStore = require('./session-store')
const production = process.env.NODE_ENV === 'production'
const sessionSecret = process.env.SESSION_SECRET
const sessionMaxAge = 24 * 60 * 60 * 1000

if (!sessionSecret || (production && Buffer.byteLength(sessionSecret) < 32)) {
    throw new Error('Set SESSION_SECRET (at least 32 bytes in production).')
}
if (production && (!process.env.DB_HOST || !process.env.DB_USER ||
    !process.env.DB_NAME || !process.env.DB_PASS || !process.env.APP_ORIGIN)) {
    throw new Error('Production requires DB_HOST, DB_USER, DB_NAME, DB_PASS and APP_ORIGIN.')
}

const db = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'onlynotes_db',
    connectionLimit: 4,
    maxIdle: 2,
    idleTimeout: 30000,
    queueLimit: 32,
    connectTimeout: 10000
});
const store = new DatabaseSessionStore(db, sessionMaxAge)
const sessionMiddleware = session({
    name: 'onlynotes.sid',
    secret: sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: production, sameSite: 'lax', maxAge: sessionMaxAge }
})
require('./passport-config')(passport, db)

app.disable('x-powered-by')
if (production) app.set('trust proxy', 1)
app.set('views', path.join(__dirname, 'views'))
app.set('view engine', 'ejs')
app.locals.messages = {}
app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('X-Frame-Options', 'DENY')
    next()
})
app.use(express.static(path.join(__dirname, 'public')))
app.use('/image', express.static(path.join(__dirname, 'image'), { maxAge: production ? '1d' : 0 }))

function sameOrigin(req, expectedOrigin) {
    const origin = req.headers.origin
    const site = req.headers['sec-fetch-site']
    return (!site || site === 'same-origin' || site === 'none') &&
        (!origin || origin === expectedOrigin)
}

app.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        !sameOrigin(req, process.env.APP_ORIGIN || `${req.protocol}://${req.get('host')}`)) {
        return res.sendStatus(403)
    }
    next()
})
app.use(express.json({ limit: '80kb' }))
app.use(express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 20 }))
app.use(sessionMiddleware)
app.use(passport.initialize())
app.use(passport.session())
app.use(methodOverride('_method'))

function validId(id) {
    return /^(?:[1-9][0-9]{0,9})$/.test(String(id)) && Number(id) <= 2147483647
}

function validText(value, maxBytes) {
    return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= maxBytes
}

function validPassword(password) {
    return validText(password, 72)
}

// Bound the number of concurrent bcrypt jobs and rate-limit each client.
const authAttempts = new Map()
let activeAuthRequests = 0
function limitAuth(req, res, next) {
    const now = Date.now()
    for (const [ip, attempt] of authAttempts) {
        if (attempt.until <= now) authAttempts.delete(ip)
    }
    const attempt = authAttempts.get(req.ip) || { count: 0, until: now + 60000 }
    if (attempt.count >= 10 || activeAuthRequests >= 2 ||
        (!authAttempts.has(req.ip) && authAttempts.size >= 1024)) {
        return res.set('Retry-After', '60').sendStatus(429)
    }
    attempt.count++
    authAttempts.set(req.ip, attempt)
    next()
}

async function runPasswordWork(operation) {
    activeAuthRequests++
    try {
        return await operation()
    } finally {
        activeAuthRequests--
    }
}

async function transaction(operation) {
    const connection = await db.promise().getConnection()
    try {
        await connection.beginTransaction()
        const result = await operation(connection)
        await connection.commit()
        return result
    } catch (err) {
        await connection.rollback()
        throw err
    } finally {
        connection.release()
    }
}

app.get('/', isUser, checkAuthenticated, (req, res) => {
    const userId = req.user.user_id;
    const leaderboardsql = `
    SELECT 
        u.name, 
        u.rank_level, 
        u.points 
    FROM user u
    ORDER BY u.points DESC 
    LIMIT 3`;
    const notesSql = `
    SELECT 
        n.*, 
        u.name AS author_name,
        u.rank_level AS author_rank,
        (SELECT GROUP_CONCAT(DISTINCT t.tag_name) FROM note_tag nt
         JOIN tag t ON t.tag_id = nt.tag_id WHERE nt.note_id = n.note_id) AS tag_list
    FROM note n
    JOIN user u ON n.uploader_id = u.user_id
    WHERE n.uploader_id != ?
      AND n.visibility = 'public'
      AND EXISTS (SELECT 1 FROM note_tag nt WHERE nt.note_id = n.note_id)
      AND n.note_id NOT IN (SELECT note_id FROM saved_notes WHERE user_id = ?)
    ORDER BY n.created_at DESC
    LIMIT 50`;
    const trendingSql = `
    SELECT 
        n.*, 
        u.name AS author_name, 
        u.rank_level AS author_rank, 
        (SELECT GROUP_CONCAT(DISTINCT t.tag_name) FROM note_tag nt
         JOIN tag t ON t.tag_id = nt.tag_id WHERE nt.note_id = n.note_id) AS tag_list
    FROM note n
    JOIN user u ON n.uploader_id = u.user_id
    WHERE n.uploader_id != ?
      AND n.visibility = 'public'
      AND EXISTS (SELECT 1 FROM note_tag nt WHERE nt.note_id = n.note_id)
      AND n.note_id NOT IN (SELECT note_id FROM saved_notes WHERE user_id = ?)
    ORDER BY 
        CASE u.rank_level
            WHEN 'Master Uploader' THEN 1
            WHEN 'Expert Uploader' THEN 2
            WHEN 'Pro Uploader' THEN 3
            WHEN 'Skilled Uploader' THEN 4
            WHEN 'Active Uploader' THEN 5
            ELSE 6 
        END ASC,
        n.upvotes DESC
    LIMIT 50`;
    db.query(leaderboardsql, (err, leaderboardresult) => {
        if (err) {
            console.error("Error fetching Leaderboard", err.code || err.name);
            leaderboardresult = [];
        }
        db.query(notesSql, [userId, userId], (err, notesresult) => {
            if (err) {
                console.error("Error fetching For You Notes", err.code || err.name);
                notesresult = [];
            }
            db.query(trendingSql, [userId, userId], (err, trendingResult) => {
                if (err) {
                    console.error("Error fetching Trending Notes", err.code || err.name);
                    trendingResult = [];
                }
                res.render('index.ejs', {
                    leaderboard: leaderboardresult || [],
                    forYouNotes: notesresult || [],
                    trendingNotes: trendingResult || [],
                    name: req.user.name
                })
            });
        });
    })
})

app.get('/login', checkNotAuthenticated,(req, res) =>{
    res.render('login.ejs')
})

app.post('/login', checkNotAuthenticated, limitAuth, (req, res, next) => {
    if (!validText(req.body?.email, 600) || typeof req.body?.password !== 'string') {
        return res.redirect('/login')
    }
    activeAuthRequests++
    passport.authenticate('local', (err, user, info) => {
        activeAuthRequests--
        if (err) return next(err);
        if (!user) {
            return res.redirect('/login'); 
        }
        if (user.status === 'banned') {
            return res.render('login.ejs', { 
                message: 'Your account has been banned for violating community guidelines.' 
            });
        }
        req.logIn(user, (err) => {
            if (err) return next(err);
            return user.role === 'admin' ? res.redirect('/admin') : res.redirect('/');
        });

    })(req, res, next);
});

app.get('/register',checkNotAuthenticated, (req, res) =>{
    res.render('register.ejs')
})

app.post('/register', checkNotAuthenticated, limitAuth, async (req, res) => {
    try {
        const { name, email, password } = req.body || {}
        if (!validText(name, 400) || [...name].length > 100 ||
            !validText(email, 600) || [...email].length > 150 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !validPassword(password)) {
            return res.redirect('/register')
        }
        const hashedPassword = await runPasswordWork(() => bcrypt.hash(password, 10))
        const sql = "INSERT INTO user (name, email, password, role, points, rank_level) values (?, ?, ?, 'user', 0, 'New Uploader')";
        db.query(sql, [name, email, hashedPassword], (err,result) =>{
            if(err){
                console.error("Registration failed:", err.code || err.name);
                return res.redirect('/register');
            }
            res.redirect('/login');
        })
    }catch{
        res.redirect('/register');
    }
})

app.get('/upload', isUser, checkAuthenticated, (req, res) => {
    res.render('upload.ejs', { name: req.user.name });
});

app.post('/upload', isUser, async (req, res) => {
    const { title, content, subtitle = '', tags: submittedTags } = req.body || {}
    const tags = typeof submittedTags === 'string'
        ? [...new Set(submittedTags.split(',').map(tag => tag.trim()).filter(Boolean))]
        : []

    if (tags.length === 0) {
        return res.send('<script>alert("You must select at least one relevant tag for your note and press enter."); window.history.back();</script>')
    }
    if (!validText(content, 65535)) {
        return res.send('<script>alert("Write a note first, up to 65,535 bytes."); window.history.back();</script>')
    }
    if (!validText(title, 1020) || [...title].length > 255 || typeof subtitle !== 'string' ||
        [...subtitle].length > 255 || tags.length > 30 || tags.some(tag => [...tag].length > 100)) {
        return res.status(400).send('Invalid note title, subtitle or tags.')
    }

    await transaction(async connection => {
        const [note] = await connection.query(
            'INSERT INTO note (title, content, subtitle, uploader_id) VALUES (?, ?, ?, ?)',
            [title, content, subtitle, req.user.user_id]
        )
        for (const tag of tags) {
            const [result] = await connection.query(
                'INSERT INTO tag (tag_name) VALUES (?) ON DUPLICATE KEY UPDATE tag_id = LAST_INSERT_ID(tag_id)',
                [tag]
            )
            await connection.query('INSERT IGNORE INTO note_tag (note_id, tag_id) VALUES (?, ?)',
                [note.insertId, result.insertId])
        }
    })
    res.redirect('/profile')
})

app.get('/chat', isUser, checkAuthenticated, (req, res) => {
    const sql = `
        SELECT u.name AS username, m.message_text AS message 
        FROM messages m 
        JOIN user u ON m.sender_id = u.user_id 
        ORDER BY m.sent_at DESC, m.message_id DESC
        LIMIT 50`;

    db.query(sql, (err, results) => {
        if (err) {
            console.error("Chat History Error:", err.code || err.name);
            return res.render('chat.ejs', { name: req.user.name, user: req.user, history: [] });
        }
        res.render('chat.ejs', { 
            name: req.user.name, 
            user: req.user, 
            history: results.reverse()
        });
    });
});



app.get('/dashboard', isUser, checkAuthenticated, async (req, res) => {
    const userName = req.user.name;
    const userId = req.user.user_id;
    const statsQuery = `
        SELECT 
            ( SELECT COUNT(*)FROM note WHERE uploader_id = ?) as notes_count,
            (SELECT IFNULL(SUM(upvotes), 0) FROM note WHERE uploader_id = ?) as total_upvotes,
            (SELECT COUNT(*) FROM saved_notes WHERE user_id = ?) as saved_count
        `;
    const notesQuery = `
        SELECT n.*, u.name as author_name,
            (SELECT GROUP_CONCAT(t.tag_name) FROM note_tag nt
             JOIN tag t ON t.tag_id = nt.tag_id WHERE nt.note_id = n.note_id) AS tags
        FROM note n
        JOIN saved_notes s ON n.note_id = s.note_id
        JOIN user u ON n.uploader_id = u.user_id
        WHERE s.user_id = ? AND n.visibility = 'public'
    `;
    db.query(statsQuery, [userId, userId, userId], (err, statsResult) => {
        if (err) {
            console.error("Database Error:", err.code || err.name);
            return res.status(500).send("Error fetching stats");
        }
        db.query(notesQuery, [userId], (err, savedNotes) => {
            if (err) {
                console.error("Database Error:", err.code || err.name);
                return res.status(500).send("Error fetching saved notes");
            }
            res.render('dashboard', {
                name: userName,
                stats: statsResult[0],
                savedNotes: savedNotes
            });
        });    
    });
});

async function updateScore(connection, note, delta) {
    await connection.query('UPDATE note SET upvotes = GREATEST(0, CAST(upvotes AS SIGNED) + ?) WHERE note_id = ?',
        [delta, note.note_id])
    await connection.query('UPDATE user SET points = GREATEST(0, CAST(points AS SIGNED) + ?) WHERE user_id = ?',
        [delta * 10, note.uploader_id])
    await connection.query(`
        UPDATE user SET rank_level = CASE
            WHEN points >= 300 THEN 'Master Uploader'
            WHEN points >= 200 THEN 'Expert Uploader'
            WHEN points >= 150 THEN 'Pro Uploader'
            WHEN points >= 100 THEN 'Skilled Uploader'
            WHEN points >= 50 THEN 'Active Uploader'
            ELSE 'New Uploader'
        END WHERE user_id = ?
    `, [note.uploader_id])
}

async function lockNote(connection, noteId) {
    const [notes] = await connection.query(
        'SELECT note_id, uploader_id, visibility FROM note WHERE note_id = ? FOR UPDATE', [noteId])
    return notes[0]
}

app.post('/unsave-note/:id', isUser, async (req, res) => {
    const noteId = req.params.id
    if (!validId(noteId)) return res.sendStatus(400)
    await transaction(async connection => {
        const note = await lockNote(connection, noteId)
        if (!note) return
        const [result] = await connection.query('DELETE FROM saved_notes WHERE user_id = ? AND note_id = ?',
            [req.user.user_id, noteId])
        if (result.affectedRows) await updateScore(connection, note, -1)
    })
    res.redirect('/dashboard')
})

app.post('/report-note', isUser, async (req, res) => {
    const { noteId, reason } = req.body || {}
    if (!validId(noteId) || !validText(reason, 4096)) return res.sendStatus(400)

    const reported = await transaction(async connection => {
        const note = await lockNote(connection, noteId)
        if (!note || note.visibility !== 'public' || note.uploader_id === req.user.user_id) return false
        const [saved] = await connection.query('SELECT 1 FROM saved_notes WHERE user_id = ? AND note_id = ?',
            [req.user.user_id, noteId])
        if (!saved.length) return false

        await connection.query('INSERT INTO reports (reporter_id, note_id, reason) VALUES (?, ?, ?)',
            [req.user.user_id, noteId, reason.trim()])
        await connection.query("UPDATE note SET visibility = 'hidden' WHERE note_id = ?", [noteId])
        const [removed] = await connection.query('DELETE FROM saved_notes WHERE note_id = ?', [noteId])
        if (removed.affectedRows) await updateScore(connection, note, -removed.affectedRows)
        return true
    })
    if (!reported) return res.status(404).json({ success: false })
    res.json({ success: true, message: 'Note reported and scrubbed from app.' })
})

app.get('/leaderboard', isUser, checkAuthenticated, (req, res) => {
    const leaderboardQuery = `
        SELECT
            COUNT(n.note_id) AS notes_uploaded,
            IFNULL(SUM(upvotes), 0) as total_upvotes,
            u.name, u.rank_level, u.points 
        FROM user u
        LEFT JOIN note n ON u.user_id = n.uploader_id
        WHERE u.status = 'active' AND u.role = 'user'
        GROUP BY u.user_id, u.name, u.rank_level, u.points
        ORDER BY u.points DESC
    `;
    db.query(leaderboardQuery, (err, results) => {
        if (err) {
                    console.error("Error Loading LeaderBoard", err.code || err.name);
                    return res.status(500).json({ error: "LeaderBoard failed" });
                }
        res.render('leaderboard', {
            name: req.user.name,
            students: results
        });
    });
});

app.get('/profile', isUser, checkAuthenticated, (req, res) => {
    const userId = req.user.user_id;
    const statsQuery = `
        SELECT 
            (SELECT COUNT(*) FROM note WHERE uploader_id = ?) as notes_count,
            (SELECT IFNULL(SUM(upvotes), 0) FROM note WHERE uploader_id = ?) as total_upvotes,
            (SELECT COUNT(*) FROM saved_notes WHERE user_id = ?) as saved_count
    `;
    const uploadedNotesQuery = `
        SELECT n.*, u.name as author_name,
            (SELECT GROUP_CONCAT(t.tag_name) FROM note_tag nt
             JOIN tag t ON t.tag_id = nt.tag_id WHERE nt.note_id = n.note_id) AS tags
        FROM note n
        JOIN user u ON n.uploader_id = u.user_id
        WHERE n.uploader_id = ?
        ORDER BY n.created_at DESC
    `;

    db.query(statsQuery, [userId, userId, userId], (err, statsResult) => {
        if (err) {
            console.error("Database Error:", err.code || err.name);
            return res.status(500).send("Error fetching stats");
        }
        db.query(uploadedNotesQuery, [userId], (err, uploadedNotes) => {
            if (err) {
                console.error("Database Error:", err.code || err.name);
                return res.status(500).send("Error fetching uploaded notes");
            }
            res.render('profile', {
                user: req.user,
                name: req.user.name,
                stats: statsResult[0],
                uploadedNotes: uploadedNotes
            });
        });
    });
});

async function deleteNote(noteId, ownerId) {
    return transaction(async connection => {
        const note = await lockNote(connection, noteId)
        if (!note || (ownerId !== undefined && note.uploader_id !== ownerId)) return false
        const [tags] = await connection.query('SELECT tag_id FROM note_tag WHERE note_id = ?', [noteId])
        await connection.query('DELETE FROM note_tag WHERE note_id = ?', [noteId])
        await connection.query('DELETE FROM note WHERE note_id = ?', [noteId])
        if (tags.length) {
            await connection.query(
                'DELETE FROM tag WHERE tag_id IN (?) AND tag_id NOT IN (SELECT tag_id FROM note_tag)',
                [tags.map(tag => tag.tag_id)]
            )
        }
        return true
    })
}

app.post('/delete-note-profile/:noteId', isUser, async (req, res) => {
    const { noteId } = req.params
    if (!validId(noteId)) return res.sendStatus(400)
    if (!await deleteNote(noteId, req.user.user_id)) return res.sendStatus(403)
    res.redirect('/profile')
})

function isUser(req, res, next) {
    if (req.isAuthenticated() && req.user.role === 'user') {
        return next();
    }
    if (req.isAuthenticated() && req.user.role === 'admin') {
        return res.redirect('/admin');
    }
    res.redirect('/login');
}

function isAdmin(req, res, next) {
    if (req.isAuthenticated()) {
        if (req.user.role === 'admin') {
            return next();
        }
        return res.redirect('/'); 
    }
    res.redirect('/login');
}

app.get('/admin', isAdmin, checkAuthenticated, (req, res) => {
    const sql = `
        SELECT r.report_id, r.reason, r.reported_at, 
            n.note_id, n.title, n.content, 
            n.uploader_id,
            r.reporter_id,
            u.name AS reporter_name
        FROM reports r
        JOIN note n ON r.note_id = n.note_id
        JOIN user u ON r.reporter_id = u.user_id
        WHERE r.status = 'open'
        ORDER BY r.reported_at DESC`;
    const bannedUsersSql = "SELECT user_id, name FROM user WHERE status = 'banned'";

    db.query(sql, (err, reports) => {
        if (err) return res.status(500).send("Database Error");
        db.query(bannedUsersSql, (err, bannedUsers) => {
            if (err) return res.status(500).send("Database Error");
            res.render('admin', { reports, name: req.user.name, bannedUsers });
        });
    });
});

app.post('/like-note/:id', isUser, async (req, res) => {
    const noteId = req.params.id
    const userId = req.user.user_id
    if (!validId(noteId)) return res.sendStatus(400)

    const saved = await transaction(async connection => {
        const note = await lockNote(connection, noteId)
        if (!note || note.visibility !== 'public' || note.uploader_id === userId) return false
        const [existing] = await connection.query('SELECT 1 FROM saved_notes WHERE user_id = ? AND note_id = ?',
            [userId, noteId])
        if (!existing.length) {
            await connection.query('INSERT INTO saved_notes (user_id, note_id) VALUES (?, ?)', [userId, noteId])
            await updateScore(connection, note, 1)
        }
        return true
    })
    if (!saved) return res.sendStatus(404)
    res.json({ success: true, message: 'Note liked and upvoted!' })
})

app.post('/admin/delete-note/:noteId', isAdmin, async (req, res) => {
    if (!validId(req.params.noteId)) return res.sendStatus(400)
    await deleteNote(req.params.noteId)
    res.redirect('/admin')
})

async function restoreNote(connection, noteId) {
    await connection.query(`
        UPDATE note n JOIN user u ON u.user_id = n.uploader_id
        SET n.visibility = 'public'
        WHERE n.note_id = ? AND u.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.note_id = n.note_id AND r.status = 'open')
    `, [noteId])
}

app.post('/admin/resolve-report/:reportId/:noteId', isAdmin, async (req, res) => {
    const { reportId, noteId } = req.params
    if (!validId(reportId) || !validId(noteId)) return res.sendStatus(400)
    const resolved = await transaction(async connection => {
        if (!await lockNote(connection, noteId)) return false
        const [result] = await connection.query(
            "UPDATE reports SET status = 'resolved' WHERE report_id = ? AND note_id = ? AND status = 'open'",
            [reportId, noteId])
        if (!result.affectedRows) return false
        await restoreNote(connection, noteId)
        return true
    })
    if (!resolved) return res.sendStatus(404)
    res.redirect('/admin')
})

async function banUser(connection, userId) {
    const [users] = await connection.query("SELECT user_id FROM user WHERE user_id = ? AND role = 'user' FOR UPDATE", [userId])
    if (!users.length) return false
    await connection.query("UPDATE user SET status = 'banned' WHERE user_id = ?", [userId])
    await connection.query("UPDATE note SET visibility = 'hidden' WHERE uploader_id = ?", [userId])
    await connection.query(`
        UPDATE reports r JOIN note n ON n.note_id = r.note_id
        SET r.status = 'resolved' WHERE n.uploader_id = ?
    `, [userId])
    return true
}

app.post('/admin/ban-uploader/:userId', isAdmin, async (req, res) => {
    const { userId } = req.params
    if (!validId(userId)) return res.sendStatus(400)
    if (!await transaction(connection => banUser(connection, userId))) return res.sendStatus(404)
    io.in(`user:${userId}`).disconnectSockets(true)
    res.redirect('/admin')
})

app.post('/admin/ban-reporter/:userId/:noteId', isAdmin, async (req, res) => {
    const { userId, noteId } = req.params
    if (!validId(userId) || !validId(noteId)) return res.sendStatus(400)
    const banned = await transaction(async connection => {
        if (!await lockNote(connection, noteId)) return false
        const [reports] = await connection.query(
            "SELECT report_id FROM reports WHERE reporter_id = ? AND note_id = ? AND status = 'open'",
            [userId, noteId])
        if (!reports.length || !await banUser(connection, userId)) return false
        const [affectedNotes] = await connection.query(
            "SELECT DISTINCT note_id FROM reports WHERE reporter_id = ? AND status = 'open'", [userId])
        await connection.query("UPDATE reports SET status = 'resolved' WHERE reporter_id = ?", [userId])
        for (const note of affectedNotes) await restoreNote(connection, note.note_id)
        return true
    })
    if (!banned) return res.sendStatus(404)
    io.in(`user:${userId}`).disconnectSockets(true)
    res.redirect('/admin')
})

app.post('/admin/unban-user/:userId', isAdmin, async (req, res) => {
    const { userId } = req.params
    if (!validId(userId)) return res.sendStatus(400)
    const unbanned = await transaction(async connection => {
        const [result] = await connection.query(
            "UPDATE user SET status = 'active' WHERE user_id = ? AND role = 'user' AND status = 'banned'", [userId])
        if (!result.affectedRows) return false
        await connection.query(`
            UPDATE note n SET n.visibility = 'public'
            WHERE n.uploader_id = ?
              AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.note_id = n.note_id AND r.status = 'open')
        `, [userId])
        return true
    })
    if (!unbanned) return res.sendStatus(404)
    res.redirect('/admin')
})

app.delete('/logout', checkAuthenticated, (req, res, next) => {
    const sessionId = req.sessionID
    req.logOut(err => {
        if (err) return next(err)
        io.in(`session:${sessionId}`).disconnectSockets(true)
        req.session.destroy(destroyError => {
            if (destroyError) return next(destroyError)
            res.clearCookie('onlynotes.sid', { httpOnly: true, secure: production, sameSite: 'lax' })
            res.redirect('/login')
        })
    })
})

function checkAuthenticated(req, res, next) {
    if (req.isAuthenticated()) return next()
    res.redirect('/login')
}

function checkNotAuthenticated(req, res, next) {
    if (req.isAuthenticated()) return res.redirect('/')
    next()
}

io.engine.use((req, res, next) => {
    if (!sameOrigin(req, process.env.APP_ORIGIN || `http://${req.headers.host}`)) {
        return next(new Error('Invalid origin'))
    }
    if (req._query.sid !== undefined) return next()
    if (io.engine.clientsCount >= 100) return next(new Error('Chat capacity reached'))
    sessionMiddleware(req, res, err => {
        if (err) return next(err)
        if (!req.session?.passport?.user) return next(new Error('Authentication required'))
        next()
    })
})

io.use((socket, next) => {
    const userId = socket.request.session?.passport?.user
    if (!userId) return next(new Error('Authentication required'))
    db.query("SELECT user_id FROM user WHERE user_id = ? AND role = 'user' AND status = 'active'",
        [userId], (err, rows) => {
            if (err || !rows.length) return next(new Error('Authentication required'))
            next()
        })
})

io.on('connection', socket => {
    const { session: loginSession, sessionID } = socket.request
    const userId = loginSession.passport.user
    socket.join(`session:${sessionID}`)
    socket.join(`user:${userId}`)
    const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, Date.parse(loginSession.cookie.expires) - Date.now()))
    socket.on('disconnect', () => clearTimeout(expiry))
    let nextMessageAt = 0
    socket.on('chatMessage', msg => {
        if (!validText(msg, 4096) || Date.now() < nextMessageAt) return
        nextMessageAt = Date.now() + 1000
        store.get(sessionID, (err, currentSession) => {
            if (err || currentSession?.passport?.user !== userId) return socket.disconnect(true)
            db.query(`
                INSERT INTO messages (sender_id, message_text)
                SELECT user_id, ? FROM user WHERE user_id = ? AND role = 'user' AND status = 'active'
            `, [msg.trim(), userId], (insertError, result) => {
                if (insertError) return console.error('Chat insert failed:', insertError.code)
                if (!result.affectedRows) return socket.disconnect(true)
                db.query('SELECT name FROM user WHERE user_id = ?', [userId], (nameError, rows) => {
                    if (!nameError && rows.length) io.emit('message', { user: rows[0].name, userId, text: msg.trim() })
                })
            })
        })
    })
})

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    const status = err.status >= 400 && err.status < 500 ? err.status : 500
    if (status === 500) console.error('Request failed:', err.code || err.name)
    res.sendStatus(status)
})

const port = Number(process.env.PORT || 3000)
const ip = process.env.IP || '127.0.0.1'
store.initialize(err => {
    if (err) {
        console.error('Database/session initialization failed:', err.code || err.name)
        process.exitCode = 1
        db.end()
        return
    }
    const prune = () => store.prune(error => {
        if (error) console.error('Session cleanup failed:', error.code || error.name)
    })
    prune()
    setInterval(prune, 15 * 60 * 1000).unref()
    http.listen(port, ip, () => console.log(`OnlyNotes listening on ${ip} port ${port}`))
})
