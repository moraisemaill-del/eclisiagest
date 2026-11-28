/**
 * Datas: as ferramentas aceitam AAAA-MM-DD (preferido) ou DD/MM/AAAA e o servidor
 * converte para o formato que cada endpoint exige. Datas impossíveis (31/02) são recusadas.
 */
import { AppError } from './errors.js';

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const BR = /^(\d{2})\/(\d{2})\/(\d{4})$/;

export function parseDate(value: string): DateParts | null {
  const text = value.trim();
  let year: number;
  let month: number;
  let day: number;
  const iso = ISO.exec(text);
  const br = BR.exec(text);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (br) {
    day = Number(br[1]);
    month = Number(br[2]);
    year = Number(br[3]);
  } else {
    return null;
  }
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return { year, month, day };
}

const pad = (value: number): string => String(value).padStart(2, '0');

export function toIsoDate(parts: DateParts): string {
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

export function toBrDate(parts: DateParts): string {
  return `${pad(parts.day)}/${pad(parts.month)}/${parts.year}`;
}

/** Converte a data informada para o formato exigido; lança erro de validação se inválida. */
export function normalizeDate(value: string, field: string, format: 'iso' | 'br'): string {
  const parts = parseDate(value);
  if (!parts) {
    throw new AppError('validacao', `Data inválida em \`${field}\`: "${value}".`, {
      service: 'servidor',
      hint: 'Use AAAA-MM-DD (ex.: 2026-03-15) com uma data que exista no calendário.',
    });
  }
  return format === 'iso' ? toIsoDate(parts) : toBrDate(parts);
}

export function normalizeTime(value: string, field: string): string {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) {
    throw new AppError('validacao', `Horário inválido em \`${field}\`: "${value}".`, {
      service: 'servidor',
      hint: 'Use HH:MM em 24 horas (ex.: 14:30).',
    });
  }
  return `${pad(Number(match[1]))}:${match[2]}`;
}

/** Competência financeira: aceita MM/AAAA ou AAAA-MM e devolve MM/AAAA. */
export function normalizeCompetence(value: string, field: string): string {
  const text = value.trim();
  const br = /^(\d{2})\/(\d{4})$/.exec(text);
  const iso = /^(\d{4})-(\d{2})$/.exec(text);
  const month = br ? Number(br[1]) : iso ? Number(iso[2]) : NaN;
  const year = br ? Number(br[2]) : iso ? Number(iso[1]) : NaN;
  if (!Number.isInteger(month) || month < 1 || month > 12 || year < 1900 || year > 2200) {
    throw new AppError('validacao', `Competência inválida em \`${field}\`: "${value}".`, {
      service: 'servidor',
      hint: 'Use MM/AAAA (ex.: 05/2026).',
    });
  }
  return `${pad(month)}/${year}`;
}
