# Nexera (AI: Deepi)

1. Open this folder in VS Code. Needs Node 18 or newer.
2. Fill in `.env`: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. Leave `GEMINI_MODEL` blank to auto-detect.
3. In Supabase, run `supabase/schema.sql` in the SQL Editor.
4. Run `npm start` and open http://localhost:3000.

To share with everyone, deploy this folder to a Node host (Render, Railway, Fly.io) and set the same values as environment variables there. Visitors need no key.
The keys stay on the server. The page only talks to `/api/llm` and `/api/state`.
