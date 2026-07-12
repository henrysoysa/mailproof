# Email QA Scanner — Setup Guide

## Step 1: Enable 2-Step Verification on your Google Account

An App Password requires 2-Step Verification to be enabled first.

1. Go to [myaccount.google.com/security](https://myaccount.google.com/security)
2. Under **"How you sign in to Google"**, click **2-Step Verification**
3. Follow the prompts to enable it (you'll need your phone)
4. Once enabled, you'll see a green checkmark next to 2-Step Verification

> If you already have 2-Step Verification enabled, skip to Step 2.

## Step 2: Generate a Gmail App Password

1. Go to [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)
2. You may be asked to sign in again
3. Under **"App name"**, type: `Email QA Scanner`
4. Click **Create**
5. Google will show you a **16-character password** (formatted as `xxxx xxxx xxxx xxxx`)
6. **Copy this password** — you won't be able to see it again

> ⚠️ This is NOT your regular Gmail password. It's a one-time generated password specifically for this app.

## Step 3: Enable IMAP in Gmail (if not already enabled)

1. Open [Gmail](https://mail.google.com)
2. Click the **gear icon** (top right) → **See all settings**
3. Go to the **"Forwarding and POP/IMAP"** tab
4. Under **IMAP access**, select **Enable IMAP**
5. Click **Save Changes**

## Step 4: Enable Gmail API in Google Cloud Console

1. Go to Google Cloud console for the project where the email address belongs to
2. Go through authentication in GCP if required
3. Enable the Gmail API

## Step 5: Configure the scanner

1. In the `email-qa-scanner` folder, copy the example config:

```bash
cp .env.example .env
```

2. Edit `.env` and fill in:

```
GMAIL_USER=henry.soysa@gmail.com
GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx    ← paste your App Password here
SENDER_FILTER=noreply@mail.flixbus.com    ← the Braze sending address
```

## Step 6: Install dependencies and run

```bash
npm install
npm run scan
```

To test without connecting to Gmail (uses mock data):

```bash
npm run scan:dry
```

## Updating the reference translations

Edit `expected-translations.csv` with the expected content for each language. The format is:

```
content_key,lang,expected_text
subject_line,es_US,"Un solo viaje, todos los partidos ⚽"
h1_text,es_US,"Un solo viaje, todos los partidos ⚽"
```

To generate this from a Braze translations CSV like the one your CRM team produces, the mapping is:

| Braze CSV column    | Scanner content_key   |
|--------------------|-----------------------|
| `id`               | `lang` (the locale)   |
| `subject_line`     | `subject_line`        |
| `preheader`        | `preheader`           |
| `h1-text`          | `h1_text`             |
| `heroimg-alt`      | `heroimg_alt`         |
| `cta_primary-label`| `cta_primary_label`   |
| `paragraph-text1`  | `paragraph_text1`     |
| `push_title`       | `push_title`          |
| `push_text`        | `push_text`           |

> Note: hyphens in Braze column names are converted to underscores in the scanner.

## Troubleshooting

**"Invalid credentials" error**
- Make sure you're using the App Password, not your regular Gmail password
- The App Password should be 16 characters (spaces are optional)
- Regenerate a new App Password if the old one isn't working

**"No emails found matching criteria"**
- Check that `SENDER_FILTER` matches the exact sender address
- Try increasing `SCAN_WINDOW_HOURS` (default is 24)
- The scanner will show recent senders to help you find the right address

**IMAP connection refused**
- Ensure IMAP is enabled in Gmail settings (Step 3)
- Some corporate networks block IMAP port 993 — try from a different network
