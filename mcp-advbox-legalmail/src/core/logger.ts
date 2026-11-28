/**
 * Log estruturado (uma linha JSON por evento) sempre em stderr.
 * No modo stdio o stdout é o canal do protocolo MCP e não pode receber mais nada.
 * Nunca registre corpos de requisição/resposta, tokens ou dados pessoais aqui.
 */
import type { LogLevel } from './config.js';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export type LogSink = (line: string, severity: Exclude<LogLevel, 'silent'>) => void;

/** Tudo em stderr: obrigatório no modo stdio. */
export const stderrSink: LogSink = (line) => console.error(line);

/** Canal conforme a gravidade: para HTTP/Workers, onde o painel de logs classifica por nível. */
export const leveledSink: LogSink = (line, severity) => {
  if (severity === 'error') console.error(line);
  else if (severity === 'warn') console.warn(line);
  else console.log(line);
};

export function createLogger(level: LogLevel, sink: LogSink = stderrSink): Logger {
  const threshold = ORDER[level];
  const emit = (severity: Exclude<LogLevel, 'silent'>, event: string, fields?: LogFields): void => {
    if (ORDER[severity] < threshold) return;
    const record: Record<string, unknown> = { ts: new Date().toISOString(), level: severity, event };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) record[key] = value;
      }
    }
    try {
      sink(JSON.stringify(record), severity);
    } catch {
      // Log nunca pode derrubar uma requisição.
    }
  };
  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
