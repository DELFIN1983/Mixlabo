// Authenticated MixLabo publisher for recipes and media.
const REPO = "DELFIN1983/Mixlabo";
const FILE = "recipes.html";
const URL = `https://api.github.com/repos/${REPO}/contents/${FILE}`;
const ORIGINS = [
  "https://mixlabo.de",
  "https://www.mixlabo.de",
  "https://delfin1983.github.io"
];

function respond(data, status, origin) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  };
  if (ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type,X-Publish-Key";
    headers["Vary"] = "Origin";
  }
  return new Response(JSON.stringify(data), { status, headers });
}

async function github(method, token, body) {
  return fetch(URL, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "MixLabo-Publisher",
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : undefined
  });
}

function encodeBytes(bytes) {
  let result = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(result);
}
function encodeHTML(html) {
  return encodeBytes(new TextEncoder().encode(html));
}

// GitHub App mode is deliberately opt-in so deployment cannot invalidate a
// working PAT before the app installation and Cloudflare secrets are ready.
let installationTokenCache;
function githubAuthMode(env) {
  return env.GITHUB_AUTH_MODE === "app" ? "app" : "pat";
}
function githubConfigured(env) {
  return githubAuthMode(env) === "app"
    ? Boolean(env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY)
    : Boolean(env.GITHUB_TOKEN);
}
function base64url(bytes) {
  return encodeBytes(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function der(tag, bytes) {
  const size = bytes.length;
  const length = [];
  if (size < 128) length.push(size);
  else {
    let n = size;
    while (n > 0) { length.unshift(n & 255); n = Math.floor(n / 256); }
    length.unshift(128 | length.length);
  }
  const out = new Uint8Array(1 + length.length + size);
  out[0] = tag;
  out.set(length, 1);
  out.set(bytes, 1 + length.length);
  return out;
}
function concatBytes(...arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}
function privateKeyDer(pem) {
  const normalized = String(pem).trim().replace(/\\n/g, "\n");
  const match = normalized.match(/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\s*([A-Za-z0-9+/=\s]+)-----END \1-----$/);
  if (!match) throw new Error("Invalid GitHub App private key format");
  const raw = Uint8Array.from(atob(match[2].replace(/\s/g, "")), c => c.charCodeAt(0));
  if (match[1] === "PRIVATE KEY") return raw;
  // GitHub may export PKCS#1 RSA PEM; Web Crypto imports PKCS#8.
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithm = Uint8Array.of(0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);
  return der(0x30, concatBytes(version, rsaAlgorithm, der(0x04, raw)));
}
async function resolveGithubToken(env) {
  if (!githubConfigured(env)) throw new Error("GitHub auth not configured");
  if (githubAuthMode(env) === "pat") return env.GITHUB_TOKEN;
  const appId = String(env.GITHUB_APP_ID).trim();
  const installationId = String(env.GITHUB_INSTALLATION_ID).trim();
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId))
    throw new Error("Invalid GitHub App identifiers");
  const pem = env.GITHUB_APP_PRIVATE_KEY;
  if (installationTokenCache && installationTokenCache.appId === appId &&
      installationTokenCache.installationId === installationId &&
      installationTokenCache.pem === pem &&
      installationTokenCache.expiresAt > Date.now() + 120000)
    return installationTokenCache.token;
  const algorithm = {name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"};
  const key = await crypto.subtle.importKey("pkcs8", privateKeyDer(pem), algorithm, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const unsigned = base64url(encoder.encode(JSON.stringify({alg:"RS256",typ:"JWT"}))) + "." +
    base64url(encoder.encode(JSON.stringify({iat:now-60,exp:now+540,iss:appId})));
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm.name,key,encoder.encode(unsigned)));
  const response = await fetch("https://api.github.com/app/installations/" + installationId + "/access_tokens", {
    method:"POST",
    headers:{
      Authorization:"Bearer " + unsigned + "." + base64url(signature),
      Accept:"application/vnd.github+json",
      "X-GitHub-Api-Version":"2022-11-28",
      "User-Agent":"MixLabo-Publisher",
      "Content-Type":"application/json"
    },
    body:JSON.stringify({repositories:[REPO.split("/")[1]],permissions:{contents:"write"}})
  });
  if (!response.ok) throw new Error("GitHub App token issuance failed");
  const data = await response.json();
  const expiresAt = Date.parse(data.expires_at);
  if (typeof data.token !== "string" || !data.token || !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now() + 120000 || data.permissions?.contents !== "write")
    throw new Error("Invalid GitHub App token response");
  installationTokenCache = {appId,installationId,pem,token:data.token,expiresAt};
  return data.token;
}

// Only authenticated requests from the allowed site reach this handler.
function mediaType(name, bytes) {
  const extension = name.split(".").pop().toLowerCase();
  const matches = (offset, signature) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (extension === "mp4" && bytes.length >= 12 && matches(4, [102, 116, 121, 112]))
    return "video/mp4";
  if (extension === "png" && matches(0, [137, 80, 78, 71, 13, 10, 26, 10]))
    return "image/png";
  if (["jpg", "jpeg"].includes(extension) && matches(0, [255, 216, 255]))
    return "image/jpeg";
  if (extension === "webp" && matches(0, [82, 73, 70, 70]) && matches(8, [87, 69, 66, 80]))
    return "image/webp";
  return null;
}

async function uploadMedia(request, env, origin, videoOnly) {
  try {
    const u = new globalThis.URL(request.url);
    const name = u.searchParams.get("name") || "";
    const limit = 10 * 1024 * 1024;
    if (!/^MixLabo_[A-Za-z0-9_-]{1,100}\.(?:mp4|jpe?g|png|webp)$/i.test(name) ||
        (videoOnly && !/^MixLabo_[A-Za-z0-9_]{1,100}\.mp4$/.test(name)))
      return respond({error:"Invalid filename"},400,origin);
    if (!request.body) return respond({error:"Missing media"},400,origin);
    if (Number(request.headers.get("Content-Length")) > limit)
      return respond({error:"Media too large"},413,origin);
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return respond({error:"Media too large"},413,origin);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk,offset);
      offset += chunk.length;
    }
    const type = mediaType(name, bytes);
    if (!type) return respond({error:"Invalid media format"},400,origin);

    const token = await resolveGithubToken(env);
    const url = `https://api.github.com/repos/${REPO}/contents/${encodeURIComponent(name)}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.object+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "MixLabo-Video",
      "Content-Type": "application/json"
    };
    const old = await fetch(url+"?ref=main",{headers});
    const body = {message:`Upload ${type.startsWith("video") ? "video" : "image"} ${name}`,content:encodeBytes(bytes),branch:"main"};
    if (old.ok) {
      if (u.searchParams.get("replace") !== "1")
        return respond({error:"File already exists"},409,origin);
      const current = await old.json();
      if (current.type !== "file" || !current.sha)
        return respond({error:"Invalid target"},409,origin);
      body.sha = current.sha;
    } else if (old.status !== 404) {
      return respond({error:"GitHub read failed",githubStatus:old.status},502,origin);
    }
    const saved = await fetch(url,{method:"PUT",headers,body:JSON.stringify(body)});
    if (!saved.ok)
      return respond({error:"Upload failed",githubStatus:saved.status},502,origin);
    const result = await saved.json();
    if (!result.commit?.sha) return respond({error:"Missing commit confirmation"},502,origin);
    const media = "https://mixlabo.de/" + encodeURIComponent(name);
    return respond({ok:true,media,...(type === "video/mp4" ? {video:media} : {}),commit:result.commit.sha},200,origin);
  } catch {
    return respond({error:"Media publishing failed"},500,origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const path = new globalThis.URL(request.url).pathname;
    if (request.method === "OPTIONS") {
      if (!ORIGINS.includes(origin)) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type,X-Publish-Key",
        "Vary": "Origin"
      }});
    }
    if (path === "/health") {
      return respond({ok:true,configured:Boolean(githubConfigured(env) && env.PUBLISH_KEY),mediaUpload:true},200,origin);
    }
    if (!ORIGINS.includes(origin)) return respond({error:"Origin denied"},403,origin);
    if (!githubConfigured(env) || !env.PUBLISH_KEY) return respond({error:"Not configured"},503,origin);
    const providedKey = request.headers.get("X-Publish-Key") || "";
    if (!providedKey || providedKey !== env.PUBLISH_KEY) return respond({error:"Unauthorized"},401,origin);

    if (path === "/github/check" && request.method === "POST") {
      try {
        const token = await resolveGithubToken(env);
        const result = await github("GET",token);
        return respond({ok:result.ok,authMode:githubAuthMode(env),githubStatus:result.status},result.ok?200:502,origin);
      } catch {
        return respond({ok:false,authMode:githubAuthMode(env),error:"GitHub authentication failed"},502,origin);
      }
    }
    if (path === "/instagram/check" && request.method === "POST") {
      try {
        const r = await fetch("https://graph.facebook.com/v27.0/17841434959386132?fields=id,username", {
          headers: {Authorization:`Bearer ${env.INSTAGRAM_ACCESS_TOKEN}`}
        });
        const data = await r.json();
        return respond(data,r.status,origin);
      } catch {
        return respond({error:"Instagram connection failed"},502,origin);
      }
    }
    if ((path === "/upload-video" || path === "/upload-media") && request.method === "POST") {
      return uploadMedia(request,env,origin,path === "/upload-video");
    }
    if (path !== "/publish" || request.method !== "POST") return respond({error:"Not found"},404,origin);
    try {
      const data = await request.json();
      const html = data.html;
      if (typeof html !== "string" || html.length < 100 || html.length > 10000000 ||
          !html.includes("MixLabo") || !/<html\b/i.test(html)) {
        return respond({error:"Invalid page"},400,origin);
      }
      const token = await resolveGithubToken(env);
      const oldFile = await github("GET",token);
      if (!oldFile.ok) return respond({error:"GitHub read failed",githubStatus:oldFile.status},502,origin);
      const current = await oldFile.json();
      const saved = await github("PUT",token,{
        message:"Publish MixLabo recipes",content:encodeHTML(html),sha:current.sha,branch:"main"
      });
      if (!saved.ok) return respond({error:"GitHub update failed"},502,origin);
      return respond({ok:true,page:"https://mixlabo.de/recipes.html"},200,origin);
    } catch {
      return respond({error:"Publishing failed"},500,origin);
    }
  }
};
