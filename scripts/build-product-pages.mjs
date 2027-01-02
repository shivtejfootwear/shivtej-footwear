// Builds one plain HTML page per active product (so Google can find it by article number and name),
// saves each product's main photo and the first photo of each colour next to it (p/img/), and refreshes sitemap.xml.
// Only product data and product photos are used; no customer data is read or written.
// Run:   node scripts/build-product-pages.mjs
// Test:  node scripts/build-product-pages.mjs --from-file=rows.json [--no-photos]
// The Supabase address and public key are read from index.html, so there is one source of truth.
import { readFile, writeFile, mkdir, readdir, rm, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://shivtejfootwear.com";
const SHOP = {
  name: "Shivtej Footwear",
  address: "Bajaj Finance, Opposite Site, Akluj, Maharashtra 413101, India",
  phone: "+918898900888",
};
const fromFile = process.argv.find((a) => a.startsWith("--from-file="))?.split("=")[1];
const NO_PHOTOS = process.argv.includes("--no-photos");
const IMG_FILE = /^[A-Za-z0-9_.-]+\.(jpg|jpeg|png|webp)$/i;

async function supabaseConfig() {
  // Test only: point at a local fake server instead of Supabase.
  if (process.env.SUPABASE_URL_OVERRIDE) return { url: process.env.SUPABASE_URL_OVERRIDE, key: "test" };
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  const url = html.match(/const SB_URL="([^"]+)"/)?.[1];
  const key = html.match(/const SB_KEY="([^"]+)"/)?.[1];
  if (!url || !key) throw new Error("Supabase settings not found in index.html");
  return { url, key };
}

async function loadSwitch(cfg) {
  // if the switch list can not be read, the build stops: wrong MRP on the pages is worse than old pages
  if (fromFile) return new Set();
  const r = await fetch(`${cfg.url}/rest/v1/rpc/site_mrp_switch_brands`, {
    method: "POST",
    headers: { apikey: cfg.key, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw new Error(`site_mrp_switch_brands failed (${r.status})`);
  return new Set((await r.json()).map((x) => String(x).toUpperCase()));
}

async function loadRows(cfg) {
  if (fromFile) return JSON.parse(await readFile(fromFile, "utf8"));
  const r = await fetch(`${cfg.url}/rest/v1/rpc/site_list_products`, {
    method: "POST",
    headers: { apikey: cfg.key, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw new Error(`site_list_products failed (${r.status})`);
  return r.json();
}

// Product photos are private (Backblaze B2). The b2-media-url function gives a short signed link
// for a file that belongs to the product. The photo is then saved here, so Google can read it.
async function fetchPhoto(cfg, productId, file) {
  // A photo moved to Supabase is a public link: downloaded straight from there (no signed link needed).
  if (/^https?:\/\//.test(file)) {
    const direct = await fetch(file);
    if (!direct.ok) throw new Error(`photo download failed (${direct.status})`);
    return Buffer.from(await direct.arrayBuffer());
  }
  const r = await fetch(`${cfg.url}/functions/v1/b2-media-url?product_id=${encodeURIComponent(productId)}&file=${encodeURIComponent(file)}`, {
    headers: { apikey: cfg.key },
  });
  if (!r.ok) throw new Error(`signed link failed (${r.status})`);
  const { url } = await r.json();
  const img = await fetch(url);
  if (!img.ok) throw new Error(`photo download failed (${img.status})`);
  return Buffer.from(await img.arrayBuffer());
}

// Width and height of a saved photo (JPEG, PNG or WebP), read from the file header.
// The page then reserves the photo's space before it loads, so nothing jumps.
function imageSize(buf) {
  try {
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
    if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const kind = buf.toString("ascii", 12, 16);
      if (kind === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (kind === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
    }
  } catch {}
  return null;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const numSort = (a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0);
const slugify = (s) => String(s ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const rupees = (n) => "₹" + Math.round(n).toLocaleString("en-IN");

// Same rules as the website: colours and sizes come from the product row; stock is per size.
let MRP_SW = new Set();   // brands in the Website MRP switch (site_mrp_switch_brands)
function toProduct(r) {
  const colours = (Array.isArray(r.colours) ? r.colours : [])
    .map((c) => {
      const name = String(typeof c === "object" ? c.name || c.colour || "" : c).trim();
      const sizes = (c && Array.isArray(c.sizes) ? c.sizes : []).map((s) =>
        typeof s === "object" ? { size: String(s.size), qty: Math.max(0, Number(s.qty) || 0) } : { size: String(s), qty: 0 });
      const images = c && Array.isArray(c.images) ? c.images : [];
      return { name, sizes, images };
    })
    .filter((c) => c.name);
  const sizes = [...new Set(colours.flatMap((c) => c.sizes.filter((s) => s.qty > 0).map((s) => s.size)))].sort(numSort);

  // The first photo the website shows: the first colour's photos, then the product's own photos. Videos are skipped.
  const allImages = [...(colours[0]?.images ?? []), ...(Array.isArray(r.images) ? r.images : [])];
  const fullName = allImages.find((x) => typeof x === "string" && IMG_FILE.test(x.split("/").pop())) || "";
  const base = fullName.split("/").pop();

  return {
    id: String(r.id),
    name: String(r.name || "").trim(),
    article: String(r.article || "").trim(),
    brand: String(r.brand || "").trim(),
    category: String(r.category || "").split(",").map((x) => x.trim()).filter(Boolean).join(", "),
    productType: String(r.product_type || "").trim(),
    price: Number(r.price) || 0,
    mrp: Number(r.mrp) || Number(r.price) || 0,
    mrpSw: MRP_SW.has(String(r.brand || "").trim().toUpperCase()),
    desc: String(r.description || "").trim(),
    colours: [...new Set(colours.map((c) => c.name))],
    sizes,
    inStock: sizes.length > 0,
    photoFile: fullName && IMG_FILE.test(base) ? fullName : "",
    photoBase: fullName && IMG_FILE.test(base) ? base : "",
    // The first photo of every other colour too: the website shows it on the product card when a size or
    // colour picks that colour. Served from this site, it needs no Backblaze download (free daily cap).
    colourPhotos: [...new Set(colours
      .map((c) => c.images.find((x) => typeof x === "string" && IMG_FILE.test(x.split("/").pop())))
      .filter((x) => x && x !== fullName))],
  };
}

// Address like /p/eeken-6102.html. If two products give the same address, the second gets -2, -3 ...
function assignSlugs(products) {
  const used = new Set(["index"]); // /p/index.html is the all-products page
  for (const p of products) {
    const base = slugify([p.brand, p.article || p.name].filter(Boolean).join(" ")) || `product-${slugify(p.id)}`;
    let slug = base;
    let n = 2;
    while (used.has(slug)) slug = `${base}-${n++}`;
    used.add(slug);
    p.slug = slug;
  }
}

// Saves the main photo of each product to p/img/. Already saved photos are not downloaded again.
// A failed photo is skipped (the page is still built). Photos no longer used are removed.
async function savePhotos(cfg, products) {
  const imgDir = path.join(ROOT, "p", "img");
  await mkdir(imgDir, { recursive: true });
  const keep = new Set();
  for (const p of products) {
    if (!p.photoBase) continue;
    const local = path.join(imgDir, p.photoBase);
    try {
      await access(local);
    } catch {
      try {
        await writeFile(local, await fetchPhoto(cfg, p.id, p.photoFile));
        console.log(`photo saved: ${p.photoBase}`);
      } catch (e) {
        console.warn(`photo skipped for ${p.slug}: ${e.message}`);
        p.photoBase = "";
        continue;
      }
    }
    keep.add(p.photoBase);
    p.photoSize = imageSize(await readFile(local));
  }
  // Colour photos (first photo of each other colour). Only new ones are downloaded; a failed one is skipped.
  for (const p of products) {
    for (const file of p.colourPhotos ?? []) {
      const b = file.split("/").pop();
      const local = path.join(imgDir, b);
      try {
        await access(local);
      } catch {
        try {
          await writeFile(local, await fetchPhoto(cfg, p.id, file));
          console.log(`colour photo saved: ${b}`);
        } catch (e) {
          console.warn(`colour photo skipped for ${p.slug}: ${e.message}`);
          continue;
        }
      }
      keep.add(b);
    }
  }
  for (const f of await readdir(imgDir, { withFileTypes: true })) {
    if (f.isFile() && !keep.has(f.name)) await rm(path.join(imgDir, f.name));
  }
  await saveThumbs(imgDir, keep);
}

// Small copies (p/img/t/, 480 px wide) for the product cards, so the shop page opens fast on a phone.
// Made from the saved photos here (no Backblaze download). Needs the free "sharp" package, which the
// workflow installs; without it the cards simply use the full photo.
async function saveThumbs(imgDir, keep) {
  let sharp;
  try {
    sharp = (await import("sharp")).default;
  } catch {
    console.warn("sharp not installed: small card photos skipped");
    return;
  }
  const tDir = path.join(imgDir, "t");
  await mkdir(tDir, { recursive: true });
  for (const name of keep) {
    const out = path.join(tDir, name.replace(/\.[a-z]+$/i, ".jpg"));
    try {
      await access(out);
    } catch {
      try {
        await sharp(path.join(imgDir, name)).rotate().resize({ width: 480, withoutEnlargement: true })
          .jpeg({ quality: 72, mozjpeg: true }).toFile(out);
      } catch (e) {
        console.warn(`small photo skipped for ${name}: ${e.message}`);
      }
    }
  }
  const want = new Set([...keep].map((n) => n.replace(/\.[a-z]+$/i, ".jpg")));
  for (const f of await readdir(tDir)) {
    if (!want.has(f)) await rm(path.join(tDir, f));
  }
}

const headOf = (p) => [p.brand, p.article || p.name].filter(Boolean).join(" ");
// Full words a customer may type: brand, article, name (if it differs from the article) and type, e.g. "SPARK 48 SFG48 SLIPPER".
// Used in the title, description, heading and structured data. The page address (slug) stays the same as before.
const normWords = (x) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const fullHeadOf = (p) => {
  let out = [p.brand, p.article || p.name].filter(Boolean).join(" ");
  // add the name and the type, but only the words that are not already in the title (no repeats)
  for (const extra of [p.name, p.productType]) {
    if (!extra) continue;
    const have = new Set(normWords(out).split(" "));
    const words = String(extra).trim().split(/\s+/).filter((w) => {
      const parts = normWords(w).split(" ").filter(Boolean);
      return parts.length && !parts.every((t) => have.has(t));
    });
    if (words.length) out += " " + words.join(" ");
  }
  return out.replace(/\s+/g, " ").trim();
};
// Other ways a customer types the article: "WL7428" is also searched as "7428" and "WL 7428" (and "SFG-48" as "48", "SFG 48").
// Google matches whole words, so these forms are written on the page too.
const altCodesOf = (p) => {
  const a = String(p.article || "").trim().toUpperCase();
  const m = /^([A-Z]{1,4})[\s.\-]?(\d{2,})([A-Z]{0,3})$/.exec(a);
  if (!m || m[2].startsWith("0")) return [];   // "AQUA-04" is a name, not a code
  const out = [m[2] + m[3], `${m[1]} ${m[2]}${m[3]}`];
  return out.filter((x) => x && x !== a);
};
const sizeAttr = (p) => (p.photoSize ? ` width="${p.photoSize.w}" height="${p.photoSize.h}"` : "");

// One small product card (link + photo + name + price). Used on product pages and the all-products page.
function cardHtml(p) {
  return `<li><a href="/p/${esc(p.slug)}.html">${p.photoBase ? `<img src="/p/img/${esc(p.photoBase)}"${sizeAttr(p)} alt="${esc(headOf(p))}" loading="lazy">` : `<i class="nop"></i>`}<span>${esc(headOf(p))}</span>${p.price ? `<b>${rupees(p.price)}</b>` : ""}</a></li>`;
}

// Up to 8 other products: same category first, then the rest. Gives every product page links from other pages.
function relatedOf(p, products) {
  const catsOf = (x) => x.category.toLowerCase().split(", ").filter(Boolean);
  const cats = new Set(catsOf(p));
  const others = products.filter((o) => o !== p);
  const same = others.filter((o) => catsOf(o).some((c) => cats.has(c)));
  const rest = others.filter((o) => !same.includes(o));
  return [...same, ...rest].slice(0, 8);
}

const CARD_CSS = `.cards{list-style:none;padding:0;margin:8px 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}
.cards a{display:block;color:#222;text-decoration:none;border:1px solid #eee;border-radius:8px;padding:8px;font-size:14px}
.cards img{display:block;width:100%;height:auto;border-radius:6px;margin-bottom:6px}
.cards b{display:block;margin-top:2px}
.cards .nop{display:block;aspect-ratio:3/4;background:#f3f3f3;border-radius:6px;margin-bottom:6px}`;

function pageHtml(p, products) {
  // Title = brand + article + name + type (what customers type when they search). Falls back to the article or name.
  const head = fullHeadOf(p);
  const url = `${SITE}/p/${p.slug}.html`;
  const related = relatedOf(p, products);
  // the real shop opens with THIS product (sizes, colours, cart), like a product page on Amazon
  const shopLink = `/?p=${encodeURIComponent(p.id)}`;
  const alts = altCodesOf(p);
  const altText = alts.length ? [p.brand, alts[0]].filter(Boolean).join(" ") : "";
  // e.g. "WALKAROO WL7428 (7428) Slipper | Shivtej Footwear, Akluj" so a search for "walkaroo 7428" finds it
  const titleHead = alts.length ? head.replace(String(p.article), `${p.article} (${alts[0]})`) : head;
  const title = `${titleHead} | Shivtej Footwear, Akluj`.slice(0, 70);
  const metaDesc = `Buy ${head}${altText ? ` (${altText})` : ""} online from Shivtej Footwear, Akluj. ${p.price ? rupees(p.price) + ". " : ""}${p.inStock ? `Sizes: ${p.sizes.join(", ")}.` : "Check the website for stock."}`.slice(0, 158);

  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    itemCondition: "https://schema.org/NewCondition",
    name: head,
    image: p.photoBase ? `${SITE}/p/img/${p.photoBase}` : undefined,
    sku: p.article || p.id,
    brand: { "@type": "Brand", name: p.brand || SHOP.name },
    category: p.category || undefined,
    color: p.colours.join(", ") || undefined,
    description: metaDesc,
    url,
    ...(p.price
      ? {
          offers: {
            "@type": "Offer",
            url,
            priceCurrency: "INR",
            price: p.price,
            availability: p.inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
            seller: { "@type": "Organization", name: SHOP.name },
          },
        }
      : {}),
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
${p.photoBase ? `<link rel="preload" as="image" href="/p/img/${esc(p.photoBase)}">` : ""}
<meta name="description" content="${esc(metaDesc)}">
<meta name="robots" content="index,follow,max-image-preview:large">
<link rel="canonical" href="${esc(url)}">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<meta property="og:type" content="product">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(metaDesc)}">
<meta property="og:url" content="${esc(url)}">
${p.photoBase ? `<meta property="og:image" content="${esc(`${SITE}/p/img/${p.photoBase}`)}">` : ""}
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#222;background:#fff;line-height:1.5}
header{padding:12px 16px;border-bottom:1px solid #eee}
header a{color:#222;text-decoration:none;font-weight:700}
main{max-width:720px;margin:0 auto;padding:16px}
nav{font-size:14px;color:#666;margin-bottom:12px}
nav a{color:#666}
.pphoto{display:block;width:100%;max-width:520px;height:auto;border-radius:8px;margin:0 0 8px}
h1{font-size:24px;margin:8px 0}
.price{font-size:20px;font-weight:700;margin:8px 0}
.price s{color:#888;font-weight:400;font-size:16px}
.meta{font-size:15px;margin:4px 0}
.btn{position:relative;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;gap:8px;margin-top:12px;padding:12px 18px;background:#2e7d32;color:#fff;border-radius:999px;text-decoration:none;font-weight:800;text-transform:uppercase;font-size:13px;letter-spacing:.4px}
.btn::after{content:"";position:absolute;top:-20%;bottom:-20%;width:50%;left:-60%;background:linear-gradient(100deg,rgba(255,255,255,0) 0%,rgba(255,255,255,.18) 35%,rgba(255,255,255,.7) 50%,rgba(255,255,255,.18) 65%,rgba(255,255,255,0) 100%);animation:btnShine 3.2s ease-in-out infinite;pointer-events:none}
.btn>*{position:relative;z-index:1}@keyframes btnShine{0%{left:-60%}60%,100%{left:120%}}
@media (prefers-reduced-motion:reduce){.btn::after{animation:none;display:none}}
footer{font-size:14px;color:#555;border-top:1px solid #eee;margin-top:24px;padding:16px}
h2{font-size:18px;margin:28px 0 4px}
${CARD_CSS}
</style>
</head>
<body>
<header><a href="/">Shivtej Footwear, Akluj</a></header>
<main>
<nav><a href="/">Home</a> &rsaquo; <a href="/p/">All products</a> &rsaquo; ${esc(head)}</nav>
${p.photoBase ? `<a href="${shopLink}"><img class="pphoto" src="/p/img/${esc(p.photoBase)}"${sizeAttr(p)} alt="${esc(head)}" fetchpriority="high"></a>` : ""}
${p.price ? `<p class="price">${p.mrp > p.price ? `<s>${rupees(p.mrp)}</s> ` : ""}${rupees(p.price)}</p>` : ""}
<h1>${esc(head)}</h1>
${p.article ? `<p class="meta"><strong>Article:</strong> ${esc(p.article)}${alts.length ? ` (also: ${esc(alts.join(", "))})` : ""}</p>` : ""}
${p.brand ? `<p class="meta"><strong>Brand:</strong> ${esc(p.brand)}</p>` : ""}
${p.category ? `<p class="meta"><strong>Category:</strong> ${esc(p.category)}</p>` : ""}
${p.colours.length ? `<p class="meta"><strong>Colours:</strong> ${esc(p.colours.join(", "))}</p>` : ""}
<p class="meta"><strong>${p.inStock ? "Sizes in stock:" : "Stock:"}</strong> ${p.inStock ? esc(p.sizes.join(", ")) : "Currently out of stock"}</p>
${p.desc ? `<p>${esc(p.desc).replace(/\n/g, "<br>")}</p>` : ""}
<p><a class="btn" href="${shopLink}"><svg width="14" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13 2L4 14h6l-1 8 9-12h-6z"/></svg><span>Buy now: choose size</span></a></p>
${related.length ? `<h2>More products</h2>\n<ul class="cards">${related.map(cardHtml).join("")}</ul>\n<p><a href="/p/">See all products</a></p>` : ""}
</main>
<footer>${esc(SHOP.name)}, ${esc(SHOP.address)}. Phone: ${esc(SHOP.phone)}</footer>
</body>
</html>
`;
}

// /p/ : one plain page that links to every product, grouped by category.
function allProductsHtml(products) {
  const url = `${SITE}/p/`;
  const title = "All products | Shivtej Footwear, Akluj";
  const desc = `All footwear and luggage at Shivtej Footwear, Akluj: ${products.length} products for men, women, kids and seniors, with price and sizes in stock.`.slice(0, 158);
  const groups = new Map();
  for (const p of products) {
    const raw = p.category.split(", ")[0] || "Other";
    const key = raw.toLowerCase(); // "Men" and "MEN" are one group
    if (!groups.has(key)) groups.set(key, { label: raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase(), list: [] });
    groups.get(key).list.push(p);
  }
  const sections = [...groups.values()]
    .sort((a, b) => (a.label === "Other") - (b.label === "Other") || a.label.localeCompare(b.label))
    .map(({ label: c, list }) => `<h2>${esc(c)}</h2>\n<ul class="cards">${list.map(cardHtml).join("")}</ul>`)
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index,follow,max-image-preview:large">
<link rel="canonical" href="${esc(url)}">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#222;background:#fff;line-height:1.5}
header{padding:12px 16px;border-bottom:1px solid #eee}
header a{color:#222;text-decoration:none;font-weight:700}
main{max-width:960px;margin:0 auto;padding:16px}
nav{font-size:14px;color:#666;margin-bottom:12px}
nav a{color:#666}
h1{font-size:24px;margin:8px 0}
h2{font-size:18px;margin:24px 0 4px}
footer{font-size:14px;color:#555;border-top:1px solid #eee;margin-top:24px;padding:16px}
${CARD_CSS}
</style>
</head>
<body>
<header><a href="/">Shivtej Footwear, Akluj</a></header>
<main>
<nav><a href="/">Home</a> &rsaquo; All products</nav>
<h1>All products</h1>
<p>Footwear and luggage from Shivtej Footwear, Akluj. Open a product to see its price, colours and sizes in stock, then buy it on the website.</p>
${sections}
<p><a class="btn" href="/">Shop on the website</a></p>
</main>
<footer>${esc(SHOP.name)}, ${esc(SHOP.address)}. Phone: ${esc(SHOP.phone)}</footer>
</body>
</html>
`;
}

// Videos and photos set in the admin (Supabase site-media) are copied to /p/media/ on this site, so visitors load
// them from the website and not from Supabase (Supabase free data limit). The website uses the copy first and the
// Supabase link only when the copy is missing (a file uploaded after the last run). Files no longer used are removed.
const MEDIA_FILE = /^[A-Za-z0-9_.-]+\.(mp4|webm|jpg|jpeg|png|webp|gif)$/i;
async function saveSiteMedia(cfg) {
  if (fromFile) return;
  let text;
  try {
    const r = await fetch(`${cfg.url}/rest/v1/site_settings?select=value&key=eq.site`, {
      headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` },
    });
    if (!r.ok) throw new Error(`site_settings failed (${r.status})`);
    text = JSON.stringify(await r.json());
  } catch (e) {
    console.warn(`site media skipped: ${e.message}`);
    return; // nothing is deleted when the settings can not be read
  }
  const base = `${cfg.url}/storage/v1/object/public/site-media/`;
  const names = new Set();
  for (const m of text.matchAll(/\/storage\/v1\/object\/public\/site-media\/([A-Za-z0-9_.-]+)/g)) {
    if (MEDIA_FILE.test(m[1])) names.add(m[1]);
  }
  const dir = path.join(ROOT, "p", "media");
  await mkdir(dir, { recursive: true });
  let added = 0;
  for (const name of names) {
    const local = path.join(dir, name);
    try { await access(local); continue; } catch {}
    try {
      const r = await fetch(base + encodeURIComponent(name));
      if (!r.ok) throw new Error(`download failed (${r.status})`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 90 * 1024 * 1024) throw new Error("too big for GitHub (over 90 MB)");
      await writeFile(local, buf);
      added++;
    } catch (e) {
      console.warn(`site media ${name}: ${e.message}`);
    }
  }
  let removed = 0;
  for (const f of await readdir(dir)) {
    if (!names.has(f)) { await rm(path.join(dir, f)); removed++; }
  }
  console.log(`Site media: ${names.size} in use, ${added} copied, ${removed} removed.`);
}

async function main() {
  const cfg = await supabaseConfig();
  MRP_SW = await loadSwitch(cfg);
  const rows = await loadRows(cfg);
  await saveSiteMedia(cfg);
  // Safety: an empty or failed read must never delete the existing pages.
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("No products returned; existing pages were not changed");

  const products = rows.map(toProduct).filter((p) => p.id && (p.name || p.article));
  assignSlugs(products);

  if (!NO_PHOTOS) await savePhotos(cfg, products);
  else for (const p of products) p.photoBase = "";

  const dir = path.join(ROOT, "p");
  await mkdir(dir, { recursive: true });
  const wanted = new Set(products.map((p) => `${p.slug}.html`));
  wanted.add("index.html");
  for (const f of await readdir(dir)) {
    if (f.endsWith(".html") && !wanted.has(f)) await rm(path.join(dir, f));
  }
  for (const p of products) await writeFile(path.join(dir, `${p.slug}.html`), pageHtml(p, products), "utf8");
  await writeFile(path.join(dir, "index.html"), allProductsHtml(products), "utf8");

  // image sitemap: each product page lists its photo, so Google can show the photo next to the result
  const entries = [
    { loc: `${SITE}/` }, { loc: `${SITE}/p/` },
    ...products.map((p) => ({ loc: `${SITE}/p/${p.slug}.html`, img: p.photoBase ? `${SITE}/p/img/${p.photoBase}` : "" })),
  ];
  const urls = entries.map((e) => e.loc);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${entries
    .map((e) => `  <url><loc>${esc(e.loc)}</loc>${e.img ? `<image:image><image:loc>${esc(e.img)}</image:loc></image:image>` : ""}</url>`)
    .join("\n")}\n</urlset>\n`;
  await writeFile(path.join(ROOT, "sitemap.xml"), sitemap, "utf8");
  console.log(`Wrote ${products.length} product pages and sitemap.xml (${urls.length} URLs).`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
