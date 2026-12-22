// Only fixed category names are public. The register's free text may contain private details.
const categories = ['Laptop', 'Desktop', 'Phone', 'Smartphone', 'Tablet', 'Printer', 'Monitor',
  'Router', 'Switch', 'Projector', 'Camera', 'Server', 'Scanner', 'UPS', 'Keyboard', 'Mouse'];

export function recoveryPage(id: string, device: { number: number; kind: string }) {
  const asset = 'ENK-DEV-' + String(device.number).padStart(6, '0');
  const kind = categories.find(name => name.toLowerCase() === device.kind.trim().toLowerCase()) || 'Equipment';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Return a device | ENAKO</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#eff5f6;color:#14253b;font:16px/1.5 system-ui,sans-serif;
display:grid;min-height:100svh;place-items:center;padding:16px}
main{background:white;width:min(100%,440px);border-radius:22px;overflow:hidden;box-shadow:0 16px 50px #16354914}
header{background:#102943;color:white;padding:22px 26px;font-size:19px;font-weight:800;letter-spacing:.12em}
section{padding:24px}h1{font-size:26px;line-height:1.2;margin:0 0 12px}p{color:#47576c}
aside{background:#edf6f5;padding:16px;border-radius:12px;color:#08645d}
strong{display:block;font:700 21px monospace;margin-top:4px}
a{display:block;color:#08645d;text-align:center;padding:13px 5px;font-weight:650;overflow-wrap:anywhere}
.contact{border:1px solid #097469;border-radius:12px;text-decoration:none;margin-top:12px}
.phone{background:#08675f;color:white}footer{border-top:1px solid #dde7ec;padding:5px;font-size:14px}
</style></head><body><main>
<header>ENAKO</header><section>
<h1>Found this device?</h1>
<p>This device is registered to ENAKO Company Ltd. Please call or email us to arrange its return.</p>
<aside>${kind} · Asset number<strong>${asset}</strong></aside>
<p>Quote the asset number when you contact us. Please leave the device locked.</p>
<a class="contact phone" href="tel:+237670671249">Call +237 6 70 67 12 49</a>
<a class="contact" href="mailto:support@enako.cm?subject=Found%20device%20${asset}">Email support@enako.cm</a>
</section><footer><a href="https://enakoos.com/app/devices/${encodeURIComponent(id)}">Sign in for full details</a></footer>
</main></body></html>`;
}
