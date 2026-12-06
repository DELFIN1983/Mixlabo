// MixLabo publisher: Git-based deployment verification; runtime behavior unchanged.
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

// Only authenticated requests from the allowed site reach this handler.
async function uploadVideo(request, env, origin) {
  try {
    const u = new globalThis.URL(request.url);
    const name = u.searchParams.get("name") || "";
    const limit = 10 * 1024 * 1024;
    if (!/^MixLabo_[A-Za-z0-9_]{1,100}\.mp4$/.test(name))
      return respond({error:"Invalid filename"},400,origin);
    if (!request.body) return respond({error:"Missing video"},400,origin);
    if (Number(request.headers.get("Content-Length")) > limit)
      return respond({error:"Video too large"},413,origin);
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return respond({error:"Video too large"},413,origin);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk,offset);
      offset += chunk.length;
    }
    if (size < 12 || String.fromCharCode(...bytes.subarray(4,8)) !== "ftyp")
      return respond({error:"Invalid MP4"},400,origin);

    const url = `https://api.github.com/repos/${REPO}/contents/${encodeURIComponent(name)}`;
    const headers = {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github.object+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "MixLabo-Video",
      "Content-Type": "application/json"
    };
    const old = await fetch(url+"?ref=main",{headers});
    const body = {message:`Upload video ${name}`,content:encodeBytes(bytes),branch:"main"};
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
    return respond({ok:true,video:"https://mixlabo.de/"+name,commit:result.commit.sha},200,origin);
  } catch {
    return respond({error:"Video publishing failed"},500,origin);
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
      return respond({ok:true,configured:Boolean(env.GITHUB_TOKEN && env.PUBLISH_KEY)},200,origin);
    }
    if (!ORIGINS.includes(origin)) return respond({error:"Origin denied"},403,origin);
    if (!env.GITHUB_TOKEN || !env.PUBLISH_KEY) return respond({error:"Not configured"},503,origin);
    const providedKey = request.headers.get("X-Publish-Key") || "";
    if (!providedKey || providedKey !== env.PUBLISH_KEY) return respond({error:"Unauthorized"},401,origin);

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
    if (path === "/upload-video" && request.method === "POST") {
      return uploadVideo(request,env,origin);
    }
    if (path !== "/publish" || request.method !== "POST") return respond({error:"Not found"},404,origin);
    try {
      const data = await request.json();
      const html = data.html;
      if (typeof html !== "string" || html.length < 100 || html.length > 10000000 ||
          !html.includes("MixLabo") || !/<html\b/i.test(html)) {
        return respond({error:"Invalid page"},400,origin);
      }
      const oldFile = await github("GET",env.GITHUB_TOKEN);
      if (!oldFile.ok) return respond({error:"GitHub read failed",githubStatus:oldFile.status},502,origin);
      const current = await oldFile.json();
      const saved = await github("PUT",env.GITHUB_TOKEN,{
        message:"Publish MixLabo recipes",content:encodeHTML(html),sha:current.sha,branch:"main"
      });
      if (!saved.ok) return respond({error:"GitHub update failed"},502,origin);
      return respond({ok:true,page:"https://mixlabo.de/recipes.html"},200,origin);
    } catch {
      return respond({error:"Publishing failed"},500,origin);
    }
  }
};
