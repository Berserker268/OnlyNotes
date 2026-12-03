const bcrypt = require('bcrypt')
const mysql = require('mysql2/promise')
const { createInterface } = require('node:readline/promises')
const { Writable } = require('node:stream')
const { readFileSync } = require('node:fs')

async function readNewPassword(userId, role) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('Use an interactive terminal for password entry.')
    }
    const abort = new AbortController()
    const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
    const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 })
    terminal.on('SIGINT', () => abort.abort())

    async function prompt(label) {
        process.stdout.write(label)
        try {
            return await terminal.question('', { signal: abort.signal })
        } finally {
            process.stdout.write('\n')
        }
    }

    try {
        const password = await prompt('New password (hidden): ')
        const confirmation = await prompt('Confirm password (hidden): ')
        if (password !== confirmation || [...password].length < 16 || Buffer.byteLength(password) > 72 ||
            password.trim() !== password || /[\u0000-\u001f\u007f]/.test(password)) {
            throw new Error('Use a matching password of at least 16 characters and at most 72 UTF-8 bytes, without control characters or surrounding whitespace.')
        }

        const phrase = `RESET ${role} ${userId}`
        if (await prompt(`Type ${phrase} to apply (hidden): `) !== phrase) {
            throw new Error('Confirmation did not match.')
        }
        return password
    } finally {
        terminal.close()
    }
}

async function main() {
    const [mode, role, userId, ...extra] = process.argv.slice(2)
    if (!['--check', '--apply'].includes(mode) || !['user', 'admin'].includes(role) ||
        !/^[1-9]\d{0,9}$/.test(userId || '') || Number(userId) > 2147483647 || extra.length) {
        throw new Error('Usage: node --env-file-if-exists=.env scripts/reset-password.js --check|--apply user|admin ACCOUNT_ID')
    }

    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASS, DB_SSL_CA } = process.env
    if (!DB_HOST || !DB_NAME || !DB_USER || DB_PASS === undefined) {
        throw new Error('Set DB_HOST, DB_NAME, DB_USER and DB_PASS explicitly.')
    }
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(DB_HOST)
    if (!loopback && !DB_PASS) {
        throw new Error('A nonempty database password is required for remote hosts.')
    }

    const connection = await mysql.createConnection({
        host: DB_HOST,
        port: Number(DB_PORT || 3306),
        database: DB_NAME,
        user: DB_USER,
        password: DB_PASS,
        connectTimeout: 10000,
        ssl: loopback && !DB_SSL_CA ? undefined : {
            rejectUnauthorized: true,
            verifyIdentity: true,
            ...(DB_SSL_CA ? { ca: readFileSync(DB_SSL_CA) } : {})
        }
    })

    try {
        const [accounts] = await connection.execute(
            'SELECT user_id FROM user WHERE user_id = ? AND role = ?', [userId, role])
        if (accounts.length !== 1) throw new Error('The selected account and role did not match.')
        if (mode === '--check') {
            console.log('Account and role verified. No database rows changed.')
            return
        }

        const hash = await bcrypt.hash(await readNewPassword(userId, role), 12)
        await connection.beginTransaction()
        try {
            const [result] = await connection.execute(
                'UPDATE user SET password = ? WHERE user_id = ? AND role = ?', [hash, userId, role])
            if (result.affectedRows !== 1) throw new Error('The selected account changed before the reset.')

            const [tables] = await connection.execute(
                "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'onlynotes_sessions'")
            if (tables.length) {
                await connection.execute(`
                    UPDATE onlynotes_sessions SET expires_at = 0
                    WHERE expires_at > ? AND JSON_UNQUOTE(JSON_EXTRACT(
                        CASE WHEN JSON_VALID(data) THEN data ELSE '{}' END, '$.passport.user'
                    )) = ?
                `, [Date.now(), userId])
            }
            await connection.commit()
        } catch (error) {
            await connection.rollback()
            throw error
        }
        console.log('Password reset complete. Existing database sessions for this account were expired if present.')
    } finally {
        await connection.end()
    }
}

main().catch(error => {
    const message = error.code || (error.constructor === Error ? error.message : 'Operation failed.')
    // Only print application-defined errors or database/OS codes, never SQL or connection details.
    console.error(message)
    process.exitCode = 1
})
