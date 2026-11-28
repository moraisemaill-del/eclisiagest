#!/usr/bin/env node
/**
 * Gera chaves de acesso pessoais para o servidor.
 *
 * Uso:
 *   npm run keygen -- gerson:admin bianca:operador estagiario:leitura
 *
 * Papéis: leitura (só consulta) | operador (consulta e cadastra) | admin (tudo, inclusive protocolar).
 * A saída traz o valor pronto para a variável MCP_ACCESS_KEYS e a chave de cada pessoa.
 */
import { randomBytes } from 'node:crypto';

const ROLES = ['leitura', 'operador', 'admin'];
const NAME = /^[A-Za-z0-9_.-]{1,40}$/;

const requested = process.argv.slice(2);
if (requested.length === 0) {
  console.error('Informe ao menos uma pessoa no formato nome:papel. Ex.: npm run keygen -- gerson:admin bianca:operador');
  process.exit(1);
}

const entries = [];
const seen = new Set();
for (const item of requested) {
  const [name, role] = item.split(':');
  if (!name || !NAME.test(name)) {
    console.error(`Nome inválido em "${item}" (use letras, números, ponto, hífen ou sublinhado).`);
    process.exit(1);
  }
  if (!role || !ROLES.includes(role)) {
    console.error(`Papel inválido em "${item}". Use: ${ROLES.join(', ')}.`);
    process.exit(1);
  }
  if (seen.has(name.toLowerCase())) {
    console.error(`Nome repetido: ${name}.`);
    process.exit(1);
  }
  seen.add(name.toLowerCase());
  entries.push({ name, role, key: randomBytes(32).toString('base64url') });
}

console.log('\n1) Valor para o segredo MCP_ACCESS_KEYS (cole inteiro, em uma linha):\n');
console.log(entries.map((entry) => `${entry.name}:${entry.role}:${entry.key}`).join(','));
console.log('\n2) Chave pessoal de cada um (entregue a cada pessoa SOMENTE a dela, por canal seguro):\n');
for (const entry of entries) console.log(`   ${entry.name} (${entry.role}): ${entry.key}`);
console.log('\n3) URL para o conector do Claude: https://SEU-SERVIDOR/mcp/<chave pessoal>');
console.log('\nGuarde estes valores agora: eles não são gravados em nenhum arquivo.\n');
