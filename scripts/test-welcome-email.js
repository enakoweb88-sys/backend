// These maintenance commands can deliver real email. Skip execution under test runners.
if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;

const nodemailer = require('nodemailer');

async function testWelcome() {
  const user = 'enakosupport@gmail.com';
  const pass = process.env.SMTP_PASS;

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user, pass },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' }
  });

  const to = 'enakoweb88@gmail.com';
  const subject = '🎉 Welcome to ENAKO, Test! Your Onboarding Guide & Login Credentials';
  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px;">
      <h2>Welcome to ENAKO!</h2>
      <p>This is a test welcome email.</p>
    </div>
  `;

  try {
    const info = await transporter.sendMail({
      from: `"ENAKO Support" <${user}>`,
      to,
      subject,
      html
    });
    console.log('✅ Welcome Email Sent Successfully! MessageId:', info.messageId);
  } catch (err) {
    console.error('Email delivery failed.');
  }
}

testWelcome();
