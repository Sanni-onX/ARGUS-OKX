# ARGUS landing site

Standalone static page — one self-contained `index.html` (no build step, no
dependencies). This is the Vercel-deployable twin of the page published as a
Claude Artifact; kept separate because Artifacts and standalone hosting need
different HTML shapes (Artifacts wrap a fragment, this is a full document).

## Deploy to Vercel

**Dashboard:** New Project → import this GitHub repo → set **Root Directory**
to `site` → Framework Preset **Other** → deploy. No build command, no output
directory override needed.

**CLI:**

```bash
cd site
npx vercel        # first deploy, follow the prompts
npx vercel --prod # promote to production
```

Vercel serves `index.html` as-is; there is nothing else to configure.
