// pages/index.js
// Minimal landing page — the real value is in /api/generate

export default function Home() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem' }}>
      <h1>🎬 Video Gen API</h1>
      <p>
        Send a <code>POST</code> request to <code>/api/generate</code> to create
        a video from an image.
      </p>

      <h2>Request body</h2>
      <pre
        style={{
          background: '#1e1e1e',
          color: '#d4d4d4',
          padding: '1rem',
          borderRadius: '6px',
          overflowX: 'auto',
        }}
      >
        {JSON.stringify(
          {
            jobId: 'job_001',
            imageUrl: 'https://example.com/photo.jpg',
            category: 'fitness',
            mood: 'happy',
          },
          null,
          2
        )}
      </pre>

      <h2>Supported moods</h2>
      <ul>
        <li>
          <strong>happy</strong> — Smile big 😄 life is good!
        </li>
        <li>
          <strong>serious</strong> — Silent moves. Loud success 🔥
        </li>
        <li>
          <strong>energetic</strong> — No limits. Only results ⚡
        </li>
        <li>
          <strong>calm</strong> — Peace within. Power without 🌊
        </li>
        <li>
          <em>anything else</em> — Stay Strong 💪
        </li>
      </ul>
    </main>
  );
}
