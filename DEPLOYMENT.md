# Deploy OnlyNotes on Alwaysdata

## Prepare the release

Review the changes and include both `image/note.jpg` and `image/note2.jpg` in the approved release. Use a Git checkout of that release or transfer the reviewed source over SFTP. Keep local environment files, database dumps, and Windows `node_modules` out of the release.

The application uses the database already imported into Alwaysdata. Back it up privately before the first launch. On startup, the app creates `onlynotes_sessions` if it is missing, then uses it to store and expire sessions. The database user needs CREATE and the SELECT, INSERT, UPDATE, and DELETE privileges used by the app. The existing application tables require no import or schema migration.

## Install through SSH

Enable an SSH key under **Remote access → SSH/SFTP** and verify the server fingerprint listed there. Replace `onlynotes` in the SSH username if the panel lists a different user. [Alwaysdata SSH documentation](https://help.alwaysdata.com/en/docs/web-hosting/remote-access/ssh/)

```sh
ssh onlynotes@ssh-onlynotes.alwaysdata.net
```

Place the release in `/home/onlynotes/onlynotes`. Choose Node.js 24 under **Environment → Node.js**, then install from the lockfile on the host.

```sh
cd /home/onlynotes/onlynotes
node --version
npm ci --omit=dev
npm audit --omit=dev
du -sh .
```

## Configure production

Set these variables in the Node.js site environment. You can also create a private `.env` in the working directory with `umask 077` and restrict an existing file with `chmod 600 .env`. The start command loads that file if present, and existing process environment variables take precedence.

```dotenv
NODE_ENV=production
APP_ORIGIN=https://onlynotes.alwaysdata.net
DB_HOST=mysql-onlynotes.alwaysdata.net
DB_PORT=3306
DB_NAME=onlynotes_db
DB_USER=onlynotes
DB_PASS=replace_with_the_database_password
SESSION_SECRET=replace_with_a_random_secret
NODE_OPTIONS=--max-old-space-size=128
```

Generate the session secret privately with `openssl rand -hex 32` and keep it stable across restarts to preserve logins. Quote password values in a `.env` file when they contain characters such as `#`. Alwaysdata sets `IP` and `PORT` for the site.

In **Web → Sites**, configure a **Node.js** site with address `onlynotes.alwaysdata.net` and working directory `/home/onlynotes/onlynotes`. Use the command below to run Node directly and avoid a persistent npm wrapper process. It is equivalent to `npm start`. Enable the HTTPS redirect and confirm the certificate is active. The app expects one trusted HTTPS reverse proxy hop. [Alwaysdata Node.js configuration](https://help.alwaysdata.com/en/docs/web-hosting/languages/nodejs/configuration/)

```sh
node --env-file-if-exists=.env server.js
```

## Verify the release

Open the HTTPS site and verify login and registration, note upload and tagging, save and unsave, reports and admin moderation, and chat in two browsers. Restart the site from the panel and verify an existing session still works. Check that both login and registration backgrounds load. Check the site logs in `~/admin/logs/sites/` if startup fails and confirm the database credentials, table privileges, and assigned bind address. [Alwaysdata site configuration](https://help.alwaysdata.com/en/docs/web-hosting/sites/add-a-site/)

Run one Node process. The app caps the database pool at four connections, limits pending queries and bcrypt concurrency, and bounds request and chat payloads. The 128 MB setting caps V8 old-space only. Monitor the whole process RSS and account disk usage under representative traffic against the 256 MB RAM and 1 GB storage limits.

Git ignores database dumps and local credentials. The schema-only installer is the permitted SQL file.

## Run locally with XAMPP

Use Node.js 22.9+ in the 22.x line or Node.js 24.x. Start XAMPP MySQL, copy `.env.example` to `.env`, and set the local database name, username, password, and port. A default XAMPP installation often uses `127.0.0.1`, port `3306`, user `root`, and an empty `DB_PASS`. Set a local session secret. From the repository directory run `npm ci` and `npm start`, then visit `http://127.0.0.1:3000`.

## Initialize an empty local database

Create a fresh database in XAMPP, then import `db/schema.sql` with phpMyAdmin or the MariaDB client. It contains table definitions only. Startup creates the sessions table. Register the first user through the app, then explicitly grant the administrator role to the verified account through a trusted database client if needed.

## Reset an existing account

Use a maintenance window and stop the app before resetting active accounts. This disconnects chat clients and prevents concurrent logins during the reset. Set the database environment variables privately. For a remote connection, the script verifies TLS. Set `DB_SSL_CA` to a trusted CA file if the database requires a private CA, or use an authenticated SSH database tunnel over loopback.

Look up the database account ID and role privately. Verify the exact account first, then run the apply command only after approval. Replace `ACCOUNT_ID` with the numeric ID and use `user` in place of `admin` for a regular account.

    node --env-file-if-exists=.env scripts/reset-password.js --check admin ACCOUNT_ID
    node --env-file-if-exists=.env scripts/reset-password.js --apply admin ACCOUNT_ID

Use a password manager to generate and store a new password, then enter it at the hidden prompts. The reset expires that account's database sessions if the session table exists. Rotate the application session secret before restarting if all outstanding sessions must be revoked. Verify the new login and confirm the previous credentials no longer work.
