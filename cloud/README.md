# cloud

Cloudflare Worker backend:
- Authenticated audio upload endpoint → **Cloudflare R2**
- Asynchronous transcription (**Cloudflare Workflows / Queues** + **Whisper / Parakeet**)
- Email delivery with transcript + private R2 recording link
