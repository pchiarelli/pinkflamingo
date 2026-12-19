// Limites em memória (revisão de segurança 19/12/2026). O app roda num
// processo só, atrás do nginx; reiniciar zera as contas, o que é aceitável.
const contas = new Map(); // chave → [timestamps]

function limpar(lista, janelaMs, agora) {
  while (lista.length && agora - lista[0] > janelaMs) lista.shift();
}

/// Registra um evento e diz se a chave passou do limite na janela.
export function estourou(chave, max, janelaMs, { registrar = true } = {}) {
  const agora = Date.now();
  const lista = contas.get(chave) || [];
  limpar(lista, janelaMs, agora);
  if (registrar) lista.push(agora);
  contas.set(chave, lista);
  return lista.length > max;
}

export function quantos(chave, janelaMs) {
  const lista = contas.get(chave) || [];
  limpar(lista, janelaMs, Date.now());
  return lista.length;
}

export function zerar(chave) { contas.delete(chave); }

// Varre chaves vazias de vez em quando para não crescer sem fim.
setInterval(() => {
  const agora = Date.now();
  for (const [k, l] of contas) { limpar(l, 24 * 3600e3, agora); if (!l.length) contas.delete(k); }
}, 10 * 60e3).unref();
