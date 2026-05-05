require("dotenv").config();
const express = require("express");
const nodemailer = require("nodemailer");
const cors = require("cors");
const multer = require("multer");
const { parse } = require("csv-parse/sync");
const path = require("path");
const fs = require("fs");

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

// ─── In-Memory "Database" ────────────────────────────────────────────────────
let templateDB = {
  subject: "",
  message: "",
  updatedAt: null,
};

let emailLogs = []; // { email, status, error, sentAt }
let sendingSession = null; // track active session

// ─── Helpers ─────────────────────────────────────────────────────────────────
function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function randomDelay(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTransporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: parseInt(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

// ─── SSE Clients ─────────────────────────────────────────────────────────────
let sseClients = [];

function broadcastSSE(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach((res) => res.write(msg));
}

// ─── Routes ──────────────────────────────────────────────────────────────────

// SSE endpoint for live updates
app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  sseClients.push(res);

  req.on("close", () => {
    sseClients = sseClients.filter((c) => c !== res);
  });
});

// Get template
app.get("/api/template", (req, res) => {
  res.json({ success: true, template: templateDB });
});

// Save template
app.post("/api/template", (req, res) => {
  const { subject, message } = req.body;
  if (!subject || !message) {
    return res.status(400).json({ success: false, error: "Subject and message are required." });
  }
  templateDB = { subject: subject.trim(), message: message.trim(), updatedAt: new Date().toISOString() };
  res.json({ success: true, template: templateDB });
});

// Parse CSV upload
app.post("/api/parse-csv", upload.single("csv"), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: "No file uploaded." });
    const content = req.file.buffer.toString("utf-8");
    const rows = parse(content, { skip_empty_lines: true, trim: true });
    const emails = [];
    rows.forEach((row) => {
      row.forEach((cell) => {
        const val = cell.trim();
        if (isValidEmail(val)) emails.push(val);
      });
    });
    if (emails.length === 0) return res.status(400).json({ success: false, error: "No valid emails found in CSV." });
    res.json({ success: true, emails: [...new Set(emails)] });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to parse CSV: " + err.message });
  }
});

// Get logs
app.get("/api/logs", (req, res) => {
  res.json({ success: true, logs: emailLogs });
});

// Clear logs
app.delete("/api/logs", (req, res) => {
  emailLogs = [];
  res.json({ success: true });
});

// Send emails
app.post("/api/send", async (req, res) => {
  const { emails } = req.body;

  if (!emails || !Array.isArray(emails) || emails.length === 0) {
    return res.status(400).json({ success: false, error: "No email addresses provided." });
  }

  if (!templateDB.subject || !templateDB.message) {
    return res.status(400).json({ success: false, error: "No template saved. Please save a template first." });
  }

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return res.status(500).json({ success: false, error: "SMTP credentials not configured. Check your .env file." });
  }

  // Validate emails
  const validEmails = [];
  const invalidEmails = [];
  emails.forEach((email) => {
    const trimmed = email.trim();
    if (isValidEmail(trimmed)) {
      validEmails.push(trimmed);
    } else {
      invalidEmails.push(trimmed);
    }
  });

  // Log invalid ones immediately
  invalidEmails.forEach((email) => {
    const logEntry = { email, status: "failed", error: "Invalid email address", sentAt: new Date().toISOString() };
    emailLogs.unshift(logEntry);
    broadcastSSE({ type: "log", log: logEntry });
  });

  if (validEmails.length === 0) {
    return res.status(400).json({ success: false, error: "No valid email addresses to send to." });
  }

  // Respond immediately, process async
  res.json({
    success: true,
    message: `Starting to send ${validEmails.length} emails...`,
    total: validEmails.length,
    invalid: invalidEmails.length,
  });

  broadcastSSE({ type: "start", total: validEmails.length + invalidEmails.length, sent: 0 });

  // Send in background
  const transporter = createTransporter();
  const minDelay = parseInt(process.env.EMAIL_DELAY_MIN) || 2000;
  const maxDelay = parseInt(process.env.EMAIL_DELAY_MAX) || 5000;

  let sentCount = invalidEmails.length; // count invalids as processed

  for (let i = 0; i < validEmails.length; i++) {
    const email = validEmails[i];
    try {
      await transporter.sendMail({
        from: `"${process.env.FROM_NAME || "Email Automation"}" <${process.env.SMTP_USER}>`,
        to: email,
        subject: templateDB.subject,
        text: templateDB.message,
        html: templateDB.message.replace(/\n/g, "<br>"),
      });

      const logEntry = { email, status: "sent", error: null, sentAt: new Date().toISOString() };
      emailLogs.unshift(logEntry);
      sentCount++;
      broadcastSSE({ type: "log", log: logEntry, progress: sentCount, total: validEmails.length + invalidEmails.length });
    } catch (err) {
      const logEntry = { email, status: "failed", error: err.message, sentAt: new Date().toISOString() };
      emailLogs.unshift(logEntry);
      sentCount++;
      broadcastSSE({ type: "log", log: logEntry, progress: sentCount, total: validEmails.length + invalidEmails.length });
    }

    // Delay between sends (skip delay after last email)
    if (i < validEmails.length - 1) {
      const delay = randomDelay(minDelay, maxDelay);
      await sleep(delay);
    }
  }

  broadcastSSE({ type: "done", total: validEmails.length + invalidEmails.length });
});

// Test SMTP connection
app.get("/api/test-smtp", async (req, res) => {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return res.json({ success: false, error: "SMTP credentials not configured in .env" });
  }
  try {
    const transporter = createTransporter();
    await transporter.verify();
    res.json({ success: true, message: "SMTP connection successful!" });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ─── Start Server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🚀 Email Automation Server running at http://localhost:${PORT}`);
  console.log(`📧 SMTP User: ${process.env.SMTP_USER || "⚠️  NOT CONFIGURED"}`);
  console.log(`\nOpen http://localhost:${PORT} in your browser\n`);
});
