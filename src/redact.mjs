// 敏感串打码：把本机凭据从命令回显里抹掉。
// 背景：全盘 + 允许命令时，AI 可以 cat .state/native-client.key 拿到控制台会话密钥，
// 再拿它调 /api/settings 改自己的权限。路径围栏挡不住子进程，只能在输出这一层截断。
const MIN_SECRET_LENGTH = 12;

export function createRedactor(getSecrets) {
  return function redact(text) {
    if (typeof text !== 'string' || !text) return text;
    let out = text;
    for (const secret of getSecrets() || []) {
      if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) continue;
      if (!out.includes(secret)) continue;
      // 保留首尾各 2 字符，方便用户确认是哪一个凭据泄漏，同时不可复用
      out = out.split(secret).join(`[REDACTED:${secret.length}:${secret.slice(0, 2)}…${secret.slice(-2)}]`);
    }
    return out;
  };
}