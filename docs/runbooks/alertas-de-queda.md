# Alertas de queda (vigia + healthchecks.io)

## Por que existe

Em novembro de 2026 a API REST do Supabase ficou três dias respondendo 503 e ninguém
soube. O domínio seguia dando 307 e o contêiner seguia `healthy`. Os avisos da Central só
aparecem para quem abre a tela. Nada saía do servidor para avisar alguém.

## Como funciona

- O serviço `scheduler` chama `/api/v1/cron/vigia` a cada 5 min.
- A vigia confere seis coisas:

  | O quê | Vira problema quando |
  |---|---|
  | Banco (API REST do Supabase) | não responde duas vezes seguidas, com 5 s entre elas |
  | Redis | não responde |
  | WAHA | não responde (sem WAHA configurado, não conta) |
  | Sessão de WhatsApp (WAHA ou Meta) | está fora de `WORKING` há 10 min ou mais |
  | Fila do agente | tem job vencido há mais de 10 min que ninguém pegou (o worker deve estar fora do ar) |
  | Central | tem job morto (`job_dead` ou `event_dead`) aberto, sem resolver |

- Depois pinga o `ALERTA_PING_URL`:
  - tudo bem: pinga a própria URL;
  - com problema: pinga `<url>/fail`, com a lista no corpo.
- O healthchecks.io avisa (e-mail, WhatsApp, Telegram, o que estiver ligado na conta) em dois casos:
  - chegou um `/fail`;
  - **o ping parou de chegar.** Isso cobre a queda do servidor inteiro, do app ou do `scheduler`.
- Quando o sistema volta ao normal, chega um aviso de "voltou".
- O que vai para o healthchecks.io: só contagens, status e minutos. Nunca nome, telefone, mensagem ou nome de sessão.

## Configurar (uma vez)

1. No healthchecks.io (a mesma conta do backup), crie um check novo:
   - **Name:** `CEMED Chat — vigia`;
   - **Schedule:** Simple, **Period 5 minutes**, **Grace Time 10 minutes**.
2. Em **Notifications**, ligue o canal em que você quer receber (e-mail já vem ligado). Use **Send test notification** para conferir que chega.
3. Copie a **Ping URL** (`https://hc-ping.com/<uuid>`) para o `.env` da produção:

   ```
   ALERTA_PING_URL=https://hc-ping.com/<uuid>
   ```

   A URL é um segredo fraco: quem a tem consegue mandar pings falsos e esconder uma queda. Não a cole em chat, issue ou PR.
4. Recrie o `app` (o `.env` só é lido na criação do contêiner) e o `scheduler` (a linha nova do crontab vem do compose):

   ```bash
   cd ~/dev/cemed-chat
   docker compose -f docker-compose.prod.yml --env-file .env up -d app scheduler
   ```

5. Confira: em até 5 min o check fica verde (**Up**) no healthchecks.io. Para rodar na hora:

   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env exec scheduler \
     sh -c 'curl -sS -H "Authorization: Bearer $CRON_BEARER" http://app:3000/api/v1/cron/vigia'
   ```

   A resposta traz `saudavel`, `problemas` e `aviso`. O `aviso` deve ser `"enviado"`.

## Quando chegar um alerta

| Mensagem | O que fazer |
|---|---|
| Banco: a API do Supabase não responde | Painel do Supabase → Project Settings → General → **Restart project** (foi o conserto em 11/2026). Confira o `/api/v1/health` depois. |
| Redis / WAHA não responde | `docker compose -f docker-compose.prod.yml ps`; reinicie o serviço caído com `up -d <serviço>`. |
| WhatsApp (waha) fora do ar: SCAN_QR_CODE ou FAILED | Conexões → reconectar e ler o QR de novo. |
| WhatsApp (meta_cloud) fora do ar | Conferir o token e o número no painel da Meta. |
| Fila do agente parada | `docker ps` (o `worker` está de pé?) e `docker logs --since 15m cemed-chat-worker-1`. |
| Job morto sem resolver na Central | Agente de IA → **Alertas**: ler, tratar a conversa e resolver o aviso. Enquanto houver um aberto, o check fica vermelho. |
| Ausência de ping (sem lista) | O servidor, o `app` ou o `scheduler` caiu. `docker ps` na VPS; se a VPS não responde, ver o painel da hospedagem. |

## O que a vigia não vê

- **Erro dentro de uma conversa** (o agente respondeu errado, o follow-up não saiu): isso continua indo para a Central.
- **Saldo da OpenRouter / chave de IA vencida:** aparece como turnos falhando e, depois de 5 tentativas, como job morto, então chega pela linha "job morto".
- **Backup:** tem check próprio no healthchecks.io (`docs/runbooks/backup-e-restauracao.md`).
