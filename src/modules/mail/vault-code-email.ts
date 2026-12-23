import { escapeEmailText } from './notification-email';

export function vaultCodeEmail(area: 'Secrets' | 'Passwords and Keys', code: string, requester: string) {
  const shared = area === 'Passwords and Keys';
  const instructions = shared
    ? 'Only approve a request you recognize. If you did not expect this request, ignore this email.'
    : 'Never share this code. If you did not request it, ignore this email and contact security.';
  return {
    subject: 'ENAKO OS ' + area + ' verification',
    text: `Your ENAKO OS ${area} code is ${code}. It expires in five minutes or when a new code is requested. Requested by ${requester}. ${instructions}`,
    html: `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:#10213a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;background:#fff;border-top:8px solid #f57b23">
<tr><td style="padding:32px 7%">
<div style="font-size:24px;font-weight:800;letter-spacing:2px">ENAKO <span style="color:#d45d0a">OS</span></div>
<h1 style="font-size:20px;line-height:28px;margin:36px 0 14px">Your ${area} access code</h1>
<div dir="ltr" style="font:700 36px/52px Arial,sans-serif;color:#101c31;letter-spacing:5px;white-space:nowrap">${code}</div>
<p style="font-size:15px;line-height:23px;margin:18px 0 24px">Enter this code in the tab where you requested it. It expires in <strong>5 minutes</strong> or when a new code is requested.</p>
<div style="border-top:1px solid #e1e6ed;padding-top:18px;font-size:14px;line-height:22px;color:#45556c">
Requested by <strong>${escapeEmailText(requester)}</strong><br>${instructions}</div>
</td></tr></table>
<p style="font-size:12px;color:#627086">ENAKO Company Ltd · Account security</p>
</td></tr></table></body></html>`,
  };
}
