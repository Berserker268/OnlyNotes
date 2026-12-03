const { Store } = require('express-session')

class DatabaseSessionStore extends Store {
    constructor(db, maxAge) {
        super()
        this.db = db
        this.maxAge = maxAge
    }

    initialize(callback) {
        this.db.query(`
            CREATE TABLE IF NOT EXISTS onlynotes_sessions (
                sid VARBINARY(128) PRIMARY KEY,
                expires_at BIGINT UNSIGNED NOT NULL,
                data TEXT NOT NULL,
                INDEX (expires_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `, callback)
    }

    get(sid, callback) {
        this.db.query(
            'SELECT data FROM onlynotes_sessions WHERE sid = ? AND expires_at > ?',
            [sid, Date.now()],
            (err, rows) => {
                if (err || !rows.length) return callback(err)
                let data
                try {
                    data = JSON.parse(rows[0].data)
                } catch (parseError) {
                    return callback(parseError)
                }
                callback(null, data)
            }
        )
    }

    set(sid, data, callback) {
        this.db.query(
            `INSERT INTO onlynotes_sessions (sid, expires_at, data) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at), data = VALUES(data)`,
            [sid, Date.parse(data.cookie.expires) || Date.now() + this.maxAge, JSON.stringify(data)],
            callback
        )
    }

    destroy(sid, callback) {
        this.db.query('DELETE FROM onlynotes_sessions WHERE sid = ?', [sid], callback)
    }

    prune(callback) {
        this.db.query('DELETE FROM onlynotes_sessions WHERE expires_at <= ? LIMIT 1000', [Date.now()], callback)
    }
}

module.exports = DatabaseSessionStore
