# scripts/

CLI utilities pra operação local e de produção.

## Lista

- `seed-tenant.ts` — Cria um tenant manualmente (modo BPO). Placeholder; implementação na Spec 01.
- `conversas-anonimizar.ts` — Lê conversas exportadas do WhatsApp ("Exportar conversa" > "Sem mídia"), anonimiza (nomes, CPF, CNPJ, telefone, e-mail, CEP, data com ano, números longos) e gera `perguntas.csv` e `casos-de-teste.json` no formato do `bench-modelos.ts`. Sem rede e sem modelo; recusa saída dentro do repositório. A saída ainda tem dado de saúde: fica na máquina da clínica e passa por revisão humana. Uso no cabeçalho do arquivo.

## Convenções

- Todos em TypeScript (executar via `npx tsx scripts/<nome>.ts`)
- Sempre validar input com Zod
- Logar via `console.error` (stderr) pra mensagens operacionais; `console.log` (stdout) só pra output estruturado consumível por pipe
- Operações destrutivas exigem flag `--confirm` ou prompt interativo
- Toda mutação relevante gera entrada em `api_audit_log` com `actor=script:<nome>`
