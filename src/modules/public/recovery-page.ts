import { landscape, motion, recoveryArt } from './recovery-art';

// Only fixed category names are public. The register's free text may contain private details.
const categories = ['Laptop', 'Desktop', 'Phone', 'Smartphone', 'Tablet', 'Printer', 'Monitor',
  'Router', 'Switch', 'Projector', 'Camera', 'Server', 'Scanner', 'UPS', 'Keyboard', 'Mouse',
  'Table', 'Voltage stabilizer', 'Refrigerator', 'Generator', 'Fire extinguisher', 'Air conditioner', 'Fan'];

const french = ['Ordinateur portable', 'Ordinateur de bureau', 'Téléphone', 'Smartphone', 'Tablette', 'Imprimante', 'Écran',
  'Routeur', 'Commutateur', 'Projecteur', 'Caméra', 'Serveur', 'Scanner', 'Onduleur', 'Clavier', 'Souris',
  'Table', 'Stabilisateur de tension', 'Réfrigérateur', 'Groupe électrogène', 'Extincteur', 'Climatiseur', 'Ventilateur'];

const paths = {
  phone: 'M5 3h4l2 5-3 2a16 16 0 0 0 6 6l2-3 5 2v4a2 2 0 0 1-2 2C10 21 3 14 3 5a2 2 0 0 1 2-2Z',
  mail: 'M2 5h20v14H2z M2 5l10 8L22 5',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 15v2',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c-5 5-5 15 0 20 5-5 5-15 0-20Z',
};
const icon = (name: keyof typeof paths) => `<svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

export function recoveryPage(id: string, device: { number: number; kind: string }) {
  const asset = 'ENK-DEV-' + String(device.number).padStart(6, '0');
  const index = categories.findIndex(name => name.toLowerCase() === device.kind.trim().toLowerCase());
  const details = 'https://enakoos.com/app/devices/' + encodeURIComponent(id);
  const page = (fr: boolean) => {
    const kind = fr ? french[index] ?? 'Équipement' : categories[index] ?? 'Equipment';
    const subject = encodeURIComponent((fr ? 'Objet trouvé ' : 'Found device ') + asset);
    return `<div class="page" lang="${fr ? 'fr' : 'en'}" id="${fr ? 'fr' : 'en'}">
${landscape}
<header><div class="wrap row">
  <span class="brand">ENAKO</span>
  <a class="language" href="#${fr ? 'en' : 'fr'}" lang="${fr ? 'en' : 'fr'}">${icon('globe')}${fr ? 'English' : 'Français'}</a>
</div></header>
<main class="wrap">
  <div class="intro">
    ${recoveryArt(categories[index] ?? 'Equipment')}
    <h1>${fr ? 'Vous avez trouvé cet objet ?' : 'Found this item?'}</h1>
    <p>${fr ? 'Cet objet appartient à ENAKO&nbsp;Company&nbsp;Ltd. Merci de nous aider à le retrouver.' : 'This belongs to ENAKO&nbsp;Company&nbsp;Ltd.<br>Thanks for helping us get it back.'}</p>
    <dl>
      <div><dt>${fr ? 'Type de matériel' : 'Equipment type'}</dt><dd>${kind}</dd></div>
      <div><dt>${fr ? 'N° d’inventaire' : 'Asset number'}</dt><dd class="number">${asset}</dd></div>
    </dl>
  </div>
  <section>
    <h2>${fr ? 'Comment nous le rendre ?' : 'Get in touch'}</h2>
    <p>${fr ? 'Indiquez le numéro ci-dessus et le lieu de découverte. Nous conviendrons ensemble d’un lieu de remise sûr.' : 'Tell us the asset number and where you found the item. We’ll agree on a safe place to meet.'}</p>
    <a class="contact call" href="tel:+237670671249">${icon('phone')}<span>${fr ? 'Appeler le' : 'Call'} +237 6 70 67 12 49</span></a>
    <a class="contact email" href="mailto:support@enako.cm?subject=${subject}">${icon('mail')}<span>support@enako.cm</span></a>
    <p class="note">${fr ? 'Si l’appareil est verrouillé, laissez-le tel quel. Ne partagez jamais votre mot de passe.' : 'If it’s locked, leave it locked. We’ll never ask for your password.'}</p>
  </section>
</main>
<footer><div class="wrap row">
  <a class="signin" href="${details}">${icon('lock')}${fr ? 'Se connecter pour voir les détails' : 'Sign in for full details'}</a>
  <small>ENAKO Company Ltd</small>
</div></footer></div>`;
  };
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#F5F7FF"><meta name="format-detection" content="telephone=no">
<title>Asset recovery | ENAKO</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:#001F5B;background:#fff;font:400 16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
.page{position:relative;isolation:isolate;min-height:100vh;min-height:100svh;display:flex;flex-direction:column;background:linear-gradient(#e6ecff,#fff 205px)}
#fr:not(:target),#fr:target+#en{display:none}
.wrap{width:min(100% - 44px,520px);margin-inline:auto}
.row,a{display:flex;align-items:center;gap:9px}
.row{justify-content:space-between}
header .row{min-height:60px}
.brand{font-weight:600;letter-spacing:.17em;font-size:17px}
a{color:inherit;text-decoration:none;min-height:44px;font-weight:400}
a:focus-visible{outline:3px solid #497cfa;outline-offset:3px}
.language,.signin{font-size:14px;gap:8px}
.language svg,.signin svg{width:17px;flex:none}
main{text-align:center;padding-bottom:24px}
p,h1,h2,dd{margin:0}
p{color:#52617e;text-wrap:pretty}

h1,h2{line-height:1.14;letter-spacing:-.045em;font-weight:400;text-wrap:balance}
h1{font-size:clamp(32px,9vw,45px);margin-bottom:12px}
h2{font-size:25px;margin-bottom:8px}
.intro p{max-width:36ch;margin:auto;text-wrap:balance}
dl{display:flex;align-items:start;justify-content:space-evenly;margin:20px 0 0;padding:5px 0}
dl div{flex:1;min-width:0;padding:0 6px}
dl div+div{border-left:1px solid #dfe5f4;flex:1.25}
dt{font-size:13px;color:#657493;margin-bottom:4px}
dd{font-size:17px;line-height:1.35;letter-spacing:-.02em;overflow-wrap:anywhere}
.number{font-variant-numeric:tabular-nums;user-select:all;-webkit-user-select:all}
section{margin-top:24px}
section p{font-size:15px}
.contact{justify-content:center;min-height:52px;font-size:16px;letter-spacing:.005em}
.contact svg{stroke-width:1.5;width:19px}
.call{margin-top:20px;background:#001F5B;color:white}
.call:hover{background:#183e91}
.email{color:#224ac0;margin:4px 0 10px}
.note{font-size:13px;line-height:1.5;color:#66728b;text-wrap:balance}
footer{margin-top:auto}
footer .row{padding:12px 0 20px;flex-wrap:wrap;gap:0 12px}
.signin:hover,.language:hover,.email:hover{text-decoration:underline}
small{font-size:12px;color:#657493}
@media(max-width:420px){footer .row{flex-direction:column}.wrap{width:calc(100% - 40px)}}
@media(max-width:350px){dd{font-size:15px}.wrap{width:calc(100% - 30px)}.contact{font-size:15px}}
@media(min-width:900px){
.page{background:linear-gradient(#eef2ff,#fff 240px)}
.wrap{width:min(100% - 120px,1080px)}
main{display:grid;grid-template-columns:1.1fr 1fr;gap:12%;align-items:start;margin-block:auto;padding:24px 0 60px}
section{margin:110px 0 0;text-align:left}h1{font-size:clamp(42px,4vw,60px)}h2{font-size:36px;margin-bottom:16px}
section p{font-size:17px}.note{font-size:14px}
header .row{min-height:88px}.call{margin-top:28px}}
${motion}
</style></head><body>${page(true)}${page(false)}</body></html>`;
}
