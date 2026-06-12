# Call Records Browser

A web application for browsing, playing, and downloading FreePBX call recordings stored in Vultr Object Storage (S3-compatible).

## Features

- 🔐 Per-user login with individual S3 bucket configurations
- 📅 Browse recordings by Year → Month → Day
- 🎵 In-browser audio playback with seek support
- ⬇️ Direct file download
- 🔍 Full-bucket search by source/destination/direction
- 🛠️ Admin panel for managing users and S3 credentials

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Start the server
```bash
npm start
```
The server runs on **http://localhost:3000** by default.

### 3. Log into the admin panel
Visit: **http://localhost:3000/admin/login**

Default credentials:
- Username: `admin`
- Password: `changeme`

**⚠️ Change the admin password immediately after first login!**

### 4. Add a user
In the admin panel, click **Add User** and fill in:
- **Username / Password** — user's login credentials
- **Display Name** — shown in the UI (e.g. "Bower Trading")
- **Endpoint** — your Vultr S3 endpoint (e.g. `https://sjc1.vultrobjects.com`)
- **Bucket Name** — the bucket containing the recordings
- **Region** — Vultr region code (e.g. `ewr1`, `sjc1`, `ams1`)
- **Access Key ID / Secret** — from your Vultr S3 credentials page
- **Key Prefix** — optional subfolder within the bucket (leave blank if recordings are at the root)

## Expected Bucket Structure

```
bucket-name/
  2024/
    01/
      15/
        in-8005338045-14067883244-20240115-083927-1744115967.43294.wav
        out-7654234484-12702935001-20240115-091235-1744117015.43299.wav
    02/
      ...
  2025/
    ...
```

FreePBX filename format:
```
{direction}-{source}-{destination}-{YYYYMMDD}-{HHMMSS}-{timestamp}.wav
```

## Configuration

### Port
Set the `PORT` environment variable:
```bash
PORT=8080 npm start
```

### Session Secret
Set `SESSION_SECRET` for production:
```bash
SESSION_SECRET=your-secret-here npm start
```

### Running with PM2 (production)
```bash
npm install -g pm2
pm2 start server.js --name call-records
pm2 save
pm2 startup
```

## Files

```
├── server.js          — Express server (all routes)
├── package.json
├── data/
│   └── config.json    — Users and admin config (auto-created)
├── views/             — EJS templates
│   ├── login.ejs
│   ├── admin.ejs
│   ├── admin-login.ejs
│   ├── years.ejs
│   ├── months.ejs
│   ├── days.ejs
│   ├── files.ejs
│   ├── search.ejs
│   └── error.ejs
└── public/
    └── style.css
```

## Security Notes

- Passwords are hashed with bcrypt (10 rounds)
- Sessions expire after 8 hours
- S3 secret keys are stored in `data/config.json` — ensure this file has appropriate permissions
- Audio files are proxied through the server (S3 bucket does NOT need to be public)
- Consider placing behind a reverse proxy (nginx/Caddy) with HTTPS in production
