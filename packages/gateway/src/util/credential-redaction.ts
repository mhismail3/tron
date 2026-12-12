export function redactCredentials(value: string): string {
  return value
    .replace(/-----BEGIN [^-\r\n]{1,80}-----[\s\S]*?-----END [^-\r\n]{1,80}-----/gu, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/gu, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1[REDACTED]");
}

export function redactCredentialUrls(value: string): string {
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s@]*@/giu, "$1[REDACTED]@")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)\?[^\s#]*/giu, "$1?[REDACTED]");
}

export function redactCredentialField(key: string, value: unknown): unknown {
  const normalized = key.replace(/([a-z0-9])([A-Z])/gu, "$1_$2");
  if (/(?:^|[-_])(?:key|api[-_]?key|authorization|password|secret|credential|token|cookie|set[-_]cookie)$/iu.test(normalized)) return "[REDACTED]";
  return typeof value === "string" ? redactCredentials(redact(value)) : value;
}

export function redact(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/((?:authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/\/Users\/[^\s'"]+/gu, "[USER_PATH]")
    .replace(/\/private\/var\/[^\s'"]+/gu, "[PRIVATE_PATH]");
}

export function redactProcessText(value: string): string {
  const secretName = "(?:api[_-]?key|access[_-]?key|access[_-]?token|auth(?:orization)?[_-]?token|token|password|passwd|secret|client[_-]?secret|private[_-]?key|session[_-]?key|cookie)";
  const quotedOrToken = "(?:\"[^\"]*\"|'[^']*'|[^\\s]+)";
  const named = value
    .replace(/(\b[A-Za-z_][A-Za-z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s]+)/gu, "$1[REDACTED]")
    .replace(new RegExp(`(\\b${secretName}\\b\\s*[=:]\\s*)${quotedOrToken}`, "giu"), "$1[REDACTED]")
    .replace(new RegExp(`(--${secretName})(?:=|\\s+)${quotedOrToken}`, "giu"), "$1=[REDACTED]")
    .replace(new RegExp(`(["']${secretName}["']\\s*:\\s*["'])[^"']*(["'])`, "giu"), "$1[REDACTED]$2")
    .replace(/(authorization\s*:\s*)[^\r\n]+/giu, "$1[REDACTED]")
    .replace(/((?:-H|--header)\s+)(["']?)([^\r\n"']+)(["']?)/giu, (_match, flag: string, openQuote: string, header: string, closeQuote: string) => {
      const separator = header.indexOf(":");
      const name = separator >= 0 ? header.slice(0, separator + 1) : "Header:";
      return `${flag}${openQuote}${name} [REDACTED]${closeQuote}`;
    })
    .replace(/((?:-b|--cookie|--cookie-jar|-u|--user|-p|--password)\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/giu, "$1[REDACTED]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token|password|secret|signature)=)[^&#\s]+/giu, "$1[REDACTED]")
    .replace(/:\/\/([^\s/:@]+):([^\s/@]+)@/gu, "://$1:[REDACTED]@");
  const credentials = redactCredentials(named);
  return credentials.replace(/\b[A-Za-z0-9_+/=-]{32,}\b/gu, (token) =>
    /[A-Za-z]/u.test(token) && /\d/u.test(token) ? "[REDACTED]" : token);
}
