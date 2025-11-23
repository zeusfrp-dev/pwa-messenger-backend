Backend para o PWA Messenger Bot

Como rodar localmente:
1. Entre em backend
2. npm install
3. copie .env.example para .env e preencha VERIFY_TOKEN pelo mesmo valor no Facebook App
4. node server.js

Para desenvolvimento com webhooks use ngrok:
ngrok http 3000
e configure o webhook do Facebook com https://<seu-ngrok>/webhook

Observações:
- Se não configurar OPENAI_KEY, o bot usará apenas FAQ (grátis).
- Configure PAGE_ACCESS_TOKEN para enviar mensagens reais.
