// Agente de WhatsApp para os anúncios — API oficial do Meta (Cloud API) + Gemini
// Hospedagem: Vercel (plano grátis). Arquivo: api/webhook.js
//
// Variáveis de ambiente no Vercel:
//   WHATSAPP_TOKEN   -> token permanente do Meta (Parte 1.4 do guia)
//   PHONE_NUMBER_ID  -> ID do número de telefone (Parte 1.3 / Parte 7)
//   VERIFY_TOKEN     -> senha inventada por você (Parte 4.2)
//   GEMINI_API_KEY   -> chave do Gemini (Parte 2)
//   GROQ_API_KEY     -> chave do Groq (reserva rápida; criada no Groq)
//   MY_NUMBER        -> (opcional) seu próprio número com DDI, ex: 5511954400047.
//                       Se preenchido, mensagens enviadas por esse número são ignoradas.
//   LOG_SECRET       -> mesmo valor do secret PAINEL_LOG_SECRET do painel no Base44.
//                       Sem ele, as mensagens não são registradas no painel.
//                       O valor nunca vai para o chat: ele fica no Vercel e no Base44.
//
// Modelo da IA: configurável pela variável GEMINI_MODEL; padrão gemini-3.8-flash.
// Os modelos Gemini 2.x foram aposentados pelo Google em dez/2026 (erro 404
// NOT_FOUND) — o Flash atual é o 3.8. Se der erro de modelo não encontrado,
// o log mostra o motivo e o modelo sugerido.
//
// Fluxo do webhook: a Meta recebe 200 na hora (para não reenviar o evento)
// e o trabalho continua em segundo plano via waitUntil — o Gemini pode ser
// lento (já levou minutos) sem travar a resposta à Meta.

const produtos = require("../data/produtos.json");

let waitUntil = null;
try {
  ({ waitUntil } = require("@vercel/functions"));
} catch (e) {
  waitUntil = null; // sem o pacote, o processamento roda aguardado mesmo assim
}

const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MY_NUMBER = process.env.MY_NUMBER || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const GRAPH_VERSION = "v21.0";

// Painel do Agente (Base44): cada mensagem recebida e cada resposta são
// registradas lá, para acompanhar as conversas no painel.
const PAINEL_LOG_URL = "https://impartial-chat-agent-flow.base44.app/api/public-routes/registrar-mensagem";
const PAINEL_LOG_SECRET = process.env.LOG_SECRET || "";

// Mensagens já processadas (a Meta às vezes reenvia o mesmo webhook;
// sem isso o cliente receberia a resposta duas vezes)
const vistos = new Set();

// Último produto que cada pessoa perguntou (memória da conversa —
// assim um "tenho sim" depois de uma pergunta sobre o GuardaCerta
// continua no mesmo assunto em vez de ser ignorado)
const ultimoProduto = new Map();

// Palavras que indicam intenção de compra ou de saber preço — mesmo sem dizer o produto
const INTENCAO = [
  "quanto custa", "qual o preço", "qual o valor", "preço", "valor",
  "quero assinar", "quero comprar", "vou assinar", "vou comprar",
  "como funciona", "como assino", "teste grátis", "teste gratis",
  "garantia", "pagamento", "pix", "cartão", "cartao", "assinar",
  "quero conhecer", "saiba mais", "me explica", "me fala mais",
  "quero saber", "queria saber", "saber sobre",
];

// Identifica o produto pela mensagem (nome do produto ou palavra-chave)
function identificarProduto(texto) {
  const t = (texto || "").toLowerCase();
  if (t.includes("guarda") || t.includes("guarda certa") || t.includes("guardacerta")) return "guardacerta";
  if (t.includes("marmita") || t.includes("marmita certa") || t.includes("marmitacerta")) return "marmitacerta";
  if (t.includes("cliente certo") || t.includes("clientecerto") || (t.includes("crm") && t.includes("cliente"))) return "clientecerto";
  if (t.includes("pequenos da") || t.includes("pequenos de") || t.includes("pequenosdefe") || t.includes("o pequenos") || t.includes("história bíblica") || t.includes("historia biblica") || t.includes("bíblia") || t.includes("biblia")) return "pequenosdefe";
  if (t.includes("fidelidade") || t.includes("fidelidadecerta") || t.includes("carimbo")) return "fidelidadecerta";
  if (t.includes("respondeai") || t.includes("responde aí") || t.includes("responde ai")) return "respondeai";
  return null;
}

function temIntencao(texto) {
  const t = (texto || "").toLowerCase();
  return INTENCAO.some((k) => t.includes(k));
}

function ehCompra(texto) {
  const t = (texto || "").toLowerCase();
  return ["quero assinar", "vou assinar", "quero comprar", "vou comprar", "quero fechar", "pode mandar o link de pagamento", "manda o checkout"].some((k) => t.includes(k));
}

function ehConhecer(texto) {
  const t = (texto || "").toLowerCase();
  return ["conhecer melhor", "saiba mais", "quero conhecer", "como funciona", "me explica", "me fala mais"].some((k) => t.includes(k));
}

// Pergunta à IA com as informações do produto — Groq primeiro (rápido,
// segundos), Gemini como reserva (vive sobrecarregado no plano grátis)
async function perguntarIA(produto, mensagemCliente) {
  const p = produtos[produto];
  const faq = p.faq.map((f) => `P: ${f.pergunta}\nR: ${f.resposta}`).join("\n\n");
  const prompt = [
    `Você é a assistente virtual do ${p.nome}, um aplicativo por assinatura.`,
    `Responda de forma curta, direta e simpática, em português do Brasil.`,
    `Não se apresente em toda mensagem — só cumprimente se a pessoa cumprimentou.`,
    `Nunca invente preço, prazo, desconto ou promessa. Use só as informações abaixo.`,
    `Se não souber a resposta, diga que vai chamar o responsável e não invente nada.`,
    `Se a mensagem do cliente for só uma confirmação curta (ex.: "sim", "tenho", "ok"), sem nenhuma pergunta, faça uma pergunta curta para continuar a conversa sobre o produto. Se ele perguntar algo ("como funciona?", "quanto custa?", "como é?"), responda com os detalhes do produto em vez de devolver uma pergunta.`,
    `Ao responder, use as informações do FAQ sem mudar o sentido delas (ex.: a troca de dia precisa da aprovação do outro responsável com um toque — nunca diga que é automática).`,
    ``,
    `INFORMAÇÕES DO PRODUTO:`,
    `Nome: ${p.nome}`,
    `Preço: ${p.preco}`,
    `Teste grátis: ${p.trial}`,
    `Garantia: ${p.garantia}`,
    `Link para assinar (checkout): ${p.checkout}`,
    `Link do app: ${p.app || "não informado"}`,
    `O link do checkout é onde o cliente assina e paga. O link do app é onde o cliente entra DEPOIS de assinar, com o mesmo e-mail da compra. Nunca apresente o link do app como o link para assinar.`,
    `O que é: ${p.resumo}`,
    ``,
    `PERGUNTAS FREQUENTES:`,
    faq,
    ``,
    `MENSAGEM DO CLIENTE: ${mensagemCliente}`,
  ].join("\n");

  // Groq primeiro: responde em segundos. Se falhar, tenta o Gemini até 3
  // vezes (esperando 5 s e depois 10 s entre as tentativas).
  const textoGroq = await tentarGroq(prompt);
  if (textoGroq) return textoGroq;
  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
  return tentarGemini(prompt, esperar);
}

// Tenta o Gemini até 3 vezes; volta "" se todas falharem
async function tentarGemini(prompt, esperar) {
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.7, maxOutputTokens: 600 },
          }),
          signal: controller.signal,
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.error("Erro Gemini:", res.status, JSON.stringify(data).slice(0, 500));
        // Sobrecarga (503), limite (429) ou erro do servidor (500): tenta de novo
        if ((res.status === 503 || res.status === 429 || res.status === 500) && tentativa < 3) {
          await esperar(tentativa === 1 ? 5000 : 10000);
          continue;
        }
        return "";
      }
      // Junta TODOS os pedaços da resposta (o Gemini pode dividir o texto em
      // várias partes; pegar só a primeira cortava a resposta no meio da frase)
      const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content &&
        data.candidates[0].content.parts) || [];
      const texto = parts.map((p) => p.text || "").join("");
      if (!texto) console.error("Gemini sem texto:", JSON.stringify(data).slice(0, 500));
      return (texto || "").trim();
    } catch (e) {
      console.error("Erro Gemini (rede/timeout):", e && e.message);
      if (tentativa < 3) {
        await esperar(tentativa === 1 ? 5000 : 10000);
        continue;
      }
      return "";
    } finally {
      clearTimeout(timer);
    }
  }
  return "";
}

// Reserva quando o Gemini falha: Groq (API compatível com OpenAI)
async function tentarGroq(prompt) {
  const GROQ_API_KEY = process.env.GROQ_API_KEY;
  if (!GROQ_API_KEY) return "";
  // Modelo atual do Groq (o llama-3.3-70b-versatile foi aposentado em 16/08/2026
  // e virou só para empresas; o substituto oficial é o openai/gpt-oss-20b)
  const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.7,
        max_tokens: 600,
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("Erro Groq:", res.status, JSON.stringify(data).slice(0, 500));
      return "";
    }
    const texto = data && data.choices && data.choices[0] && data.choices[0].message &&
      data.choices[0].message.content;
    if (!texto) console.error("Groq sem texto:", JSON.stringify(data).slice(0, 500));
    return (texto || "").trim();
  } catch (e) {
    console.error("Erro Groq (rede/timeout):", e && e.message);
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// Envia a resposta de volta pelo WhatsApp; devolve o id da mensagem enviada (wamid) ou null
async function enviarWhatsApp(para, texto) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: para,
      type: "text",
      text: { body: texto, preview_url: true },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) console.error("Erro ao enviar WhatsApp:", JSON.stringify(data));
  return res.ok && data.messages && data.messages[0] ? data.messages[0].id : null;
}

// Registra uma mensagem no Painel do Agente (Base44) — nunca trava a resposta:
// se o painel estiver fora do ar, só registra o erro no log e segue.
async function registrarNoPainel({ numero, direcao, texto, produto, idExterno }) {
  if (!PAINEL_LOG_SECRET) {
    console.error("Painel: LOG_SECRET não configurado no Vercel — mensagem não registrada");
    return; // sem o secret no Vercel, não registra nada
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(PAINEL_LOG_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Log-Secret": PAINEL_LOG_SECRET },
      body: JSON.stringify({ numero, direcao, texto, produto: produto || null, id_externo: idExterno || null }),
      signal: controller.signal,
    });
    console.log("Painel registrar:", direcao, "status", res.status);
    if (!res.ok) console.error("Painel recusou o registro:", res.status, (await res.text().catch(() => "")).slice(0, 200));
  } catch (e) {
    console.error("Erro ao registrar no painel:", e && e.message);
  } finally {
    clearTimeout(timer);
  }
}

// Envia pelo WhatsApp e registra a resposta no painel
async function enviarELogar(para, texto, produto) {
  const id = await enviarWhatsApp(para, texto);
  await registrarNoPainel({ numero: para, direcao: "enviada", texto, produto, idExterno: id });
}

// Processa um evento do webhook (roda em segundo plano, depois do 200)
async function processarWebhook(body) {
  const entries = body.entry || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const msg of value.messages || []) {
        if (msg.type !== "text" || !msg.text || !msg.text.body) continue;
        if (msg.id) {
          if (vistos.has(msg.id)) continue; // webhook duplicado da Meta
          vistos.add(msg.id);
          if (vistos.size > 500) vistos.clear();
        }
        const de = msg.from;
        if (MY_NUMBER && de === MY_NUMBER) continue; // ignora mensagens enviadas por você
        const texto = msg.text.body;

        // Roteador: identifica o produto. Se a mensagem não cita o produto,
        // usa o último produto que essa pessoa perguntou (memória da conversa).
        let produto = identificarProduto(texto);
        if (produto) {
          ultimoProduto.set(de, produto);
          if (ultimoProduto.size > 500) ultimoProduto.clear();
        } else {
          produto = ultimoProduto.get(de) || null;
        }
        // Registra a mensagem recebida no painel (antes de responder)
        await registrarNoPainel({ numero: de, direcao: "recebida", texto, produto, idExterno: msg.id || null });
        if (!produto) {
          if (temIntencao(texto)) {
            await enviarELogar(
              de,
              "Olá! Sou a assistente virtual. Você quer saber sobre qual produto: GuardaCerta (guarda compartilhada), MarmitaCerta (marmitas fitness), ClienteCerto (CRM para vendas no WhatsApp), Pequenos de Fé (histórias bíblicas para crianças), FidelidadeCerta (fidelidade para barbearias e salões) ou RespondeAí (atendente de WhatsApp para lojas)?",
              null
            );
          } else {
            console.log("Ignorado (sem produto e sem intenção):", texto.slice(0, 80));
          }
          continue;
        }

        const p = produtos[produto];
        let resposta = await perguntarIA(produto, texto);
        if (!resposta) {
          resposta = "Obrigada pela mensagem! Vou chamar o responsável para te atender, um instante.";
          await enviarELogar(de, resposta, produto);
          continue;
        }
        // Garante o link certo no final, conforme a intenção
        if (ehCompra(texto) && !resposta.includes(p.checkout)) {
          resposta += `\n\nAqui está o link para assinar: ${p.checkout}`;
        } else if (ehConhecer(texto) && !resposta.includes(p.pagina)) {
          resposta += `\n\nAqui você conhece melhor: ${p.pagina}`;
        }
        await enviarELogar(de, resposta, produto);
      }
    }
  }
}

module.exports = async (req, res) => {
  // Verificação do webhook pelo Meta (GET com hub.challenge) e checagem de saúde
  if (req.method === "GET") {
    const q = req.query || {};
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === VERIFY_TOKEN) {
      return res.status(200).send(q["hub.challenge"]);
    }
    return res.status(200).send("OK - Agente WhatsApp");
  }

  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  // Responde 200 na hora: a Meta para de reenviar o evento. O trabalho
  // continua em segundo plano (waitUntil mantém a função viva no Vercel).
  res.status(200).send("EVENT_RECEIVED");
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const trabalho = processarWebhook(body);
    if (waitUntil) {
      waitUntil(trabalho);
    } else {
      await trabalho;
    }
  } catch (e) {
    console.error("Erro no webhook:", e);
  }
};
