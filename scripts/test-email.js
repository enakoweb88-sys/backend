// These maintenance commands can deliver real email. Skip execution under test runners.
if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;

const nodemailer = require('nodemailer');

const host = process.env.SMTP_HOST || 'smtp.gmail.com';
const port = parseInt(process.env.SMTP_PORT || '587', 10);
const user = process.env.SMTP_USER || 'enakosupport@gmail.com';
const pass = process.env.SMTP_PASS;

console.log('SMTP operation started.');

const transporter = nodemailer.createTransport({
  host,
  port,
  secure: port === 465,
  requireTLS: port !== 465,
  auth: {
    user,
    pass,
  },
  tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' }
});

transporter.verify((error, success) => {
  if (error) {
    console.error('Email delivery failed.');
  } else {
    console.log('✅ SMTP Connection Success! Server is ready to send messages.');
    
    transporter.sendMail({
      from: `"ENAKO Support" <${user}>`,
      to: 'enakoweb88@gmail.com',
      subject: '🧪 ENAKO OS Production SMTP Test Email',
      html: '<h1>SMTP Test Success!</h1><p>If you see this email, Gmail App Password SMTP is working 100%.</p>'
    }).then(info => {
      console.log('📧 Test email sent! MessageId:', info.messageId);
    }).catch(err => {
      console.error('Email delivery failed.');
    });
  }
});
