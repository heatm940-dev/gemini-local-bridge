import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

// Reserve the actual bridge socket before asking Cloudflare to publish it.
export async function openQuickTunnel(port, executable, onLost) {
  const unavailable = (_req, res) => { res.writeHead(503); res.end(); };
  const socket = http.createServer(unavailable);
  socket.listen(port, '127.0.0.1');
  await once(socket, 'listening');
  let child, closing = false, ready = false;
  const cleanupChild = () => { if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill(); };
  const close = async () => {
    process.removeListener('exit', cleanupChild);
    closing = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit').catch(() => {});
      child.kill();
      await ended;
    }
    if (socket.listening) {
      const ended = once(socket, 'close');
      socket.close();
      socket.closeAllConnections();
      await ended;
    }
  };
  try {
    child = spawn(executable, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + socket.address().port],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    process.once('exit', cleanupChild);
    const origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Cloudflare did not return a temporary address within 60 seconds.')), 60000);
      const fail = error => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', () => {
        fail(new Error('Cloudflare Tunnel stopped. Check network and cloudflared configuration.'));
        if (ready && !closing) onLost();
      });
      for (const stream of [child.stdout, child.stderr]) {
        const lines = createInterface({ input: stream });
        lines.on('line', line => {
          const match = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|\||$)/i);
          if (match) { clearTimeout(timer); ready = true; resolve(match[0]); }
        });
      }
    });
    return { socket, unavailable, origin, close };
  } catch (error) {
    await close(); throw error;
  }
}
