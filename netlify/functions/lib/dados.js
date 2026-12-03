/**
 * VIVA Eventos · núcleo do relatório de mídia.
 *
 * Busca os dois lados da história e os cruza:
 *   Meta Ads  -> quanto custou, quanta entrega, quantos cliques (por criativo
 *                e por praça)
 *   Kommo     -> quantos leads chegaram, de qual anúncio, com que qualidade e
 *                em que ponto do funil comercial estão
 *
 * O cruzamento acontece pela UTM que a landing grava no lead:
 *   utm_source   = nome da campanha   ex.: "[09/26] [LM] [CADASTRO] Expansão #2"
 *   utm_medium   = conjunto / praça   ex.: "[INTERESSES] Belém - PA"
 *   utm_campaign = criativo           ex.: "IMG01"
 *
 * Nenhum dado pessoal sai daqui. As funções de agregação devolvem apenas
 * contagens e somas: o relatório é publicado numa URL aberta, então nome,
 * telefone e anotação comercial nunca entram no resultado.
 *
 * Este arquivo não é uma função: mora em lib/ e é importado pelas funções.
 */

/* ------------------------------------------------------------------ *
 * Meta Marketing API
 * ------------------------------------------------------------------ */

/**
 * Insights por anúncio no período.
 *
 * O nível "ad" é o que permite separar por criativo; adset_name traz a praça.
 * Paginamos porque uma conta com muitos anúncios não cabe numa resposta só.
 */
async function buscarMeta(de, ate) {
  const token = process.env.META_TOKEN;
  const conta = process.env.META_AD_ACCOUNT_ID;
  if (!token || !conta) {
    throw new Error('META_TOKEN ou META_AD_ACCOUNT_ID não configurados');
  }

  /* A versão fica em variável de ambiente porque a Meta aposenta versões a
     cada ~2 anos. Se a API responder "Unsupported get request", suba este
     número em vez de mexer no código. */
  const versao = process.env.META_API_VERSION || 'v23.0';
  const act = conta.startsWith('act_') ? conta : `act_${conta}`;

  const campos = [
    'ad_name', 'adset_name', 'campaign_name',
    'spend', 'impressions', 'reach',
    'inline_link_clicks', 'actions'
  ].join(',');

  let url = `https://graph.facebook.com/${versao}/${act}/insights` +
    `?level=ad&fields=${campos}` +
    `&time_range=${encodeURIComponent(JSON.stringify({ since: de, until: ate }))}` +
    `&time_increment=all_days&limit=500&access_token=${encodeURIComponent(token)}`;

  const linhas = [];
  /* Teto de páginas: uma paginação quebrada não pode rodar para sempre dentro
     de uma função com tempo limitado. */
  for (let pagina = 0; pagina < 20 && url; pagina++) {
    const r = await fetch(url);
    const corpo = await r.json();
    if (!r.ok) {
      const msg = corpo && corpo.error ? corpo.error.message : `HTTP ${r.status}`;
      throw new Error(`Meta: ${msg}`);
    }
    linhas.push(...(corpo.data || []));
    url = corpo.paging && corpo.paging.next ? corpo.paging.next : null;
  }

  /* As conversoes personalizadas chegam nas acoes como
     "offsite_conversion.custom.<id>", sem nome. Este mapa traduz o id para o
     nome que o time deu no Gerenciador, e e o que permite achar o evento de
     formulario iniciado sem ninguem ter que descobrir e configurar o id. */
  const nomesDeConversao = await buscarConversoes(versao, act, token);

  return linhas.map(function (l) {
    return {
      criativo: l.ad_name || 'sem nome',
      praca: limparPraca(l.adset_name),
      campanha: l.campaign_name || '',
      gasto: Number(l.spend || 0),
      impressoes: Number(l.impressions || 0),
      alcance: Number(l.reach || 0),
      cliques: Number(l.inline_link_clicks || 0),
      visitas: extrairAcao(l.actions, 'landing_page_view'),
      /* "1 - Iniciou Forms" e "2 - Enviou Forms" sao etapas diferentes e ambas
         contem "Forms": casar so por "form" somaria as duas. */
      formularios: extrairPorNome(l.actions, nomesDeConversao, INICIO, ENVIO),
      cadastros: extrairPorNome(l.actions, nomesDeConversao, ENVIO, INICIO),
      acoes: nomearAcoes(l.actions, nomesDeConversao)
    };
  });
}

/* Conversoes personalizadas da conta: id -> nome. Um erro aqui nao pode
   derrubar o relatorio inteiro, entao devolve mapa vazio e segue. */
async function buscarConversoes(versao, act, token) {
  try {
    const r = await fetch(`https://graph.facebook.com/${versao}/${act}/customconversions` +
      `?fields=id,name&limit=200&access_token=${encodeURIComponent(token)}`);
    const c = await r.json();
    const mapa = {};
    (c.data || []).forEach(function (x) { mapa[String(x.id)] = x.name; });
    return mapa;
  } catch (err) {
    return {};
  }
}

/* Padroes dos dois eventos do formulario. Ficam aqui em cima porque a
   distincao entre eles e o que separa "comecou a se candidatar" de
   "terminou", e errar isso inverte a leitura do funil. */
const INICIO = /iniciou|inicio|início|começou|comecou|start/i;
const ENVIO = /enviou|enviad|cadastr|complet|candidat|inscri|submit/i;

/* Soma as acoes cujo NOME casa com o padrao, descartando as que casam com o
   padrao de exclusao. Usar o nome, e nao o id, deixa o relatorio sobreviver a
   uma conversao recriada com id novo. */
function extrairPorNome(acoes, nomes, padrao, excluir) {
  if (!Array.isArray(acoes)) return 0;
  let soma = 0;
  acoes.forEach(function (a) {
    const nome = nomeDaAcao(a.action_type, nomes);
    if (!padrao.test(nome)) return;
    if (excluir && excluir.test(nome)) return;
    soma += Number(a.value || 0);
  });
  return soma;
}

/* Todas as acoes com nome legivel, para o relatorio poder mostrar quais
   eventos existem sem que ninguem precise decorar ids. */
function nomearAcoes(acoes, nomes) {
  const fora = {};
  (acoes || []).forEach(function (a) {
    const nome = nomeDaAcao(a.action_type, nomes);
    fora[nome] = (fora[nome] || 0) + Number(a.value || 0);
  });
  return fora;
}

function nomeDaAcao(tipo, nomes) {
  const m = String(tipo || '').match(/^offsite_conversion\.custom\.(\d+)$/);
  if (m && nomes[m[1]]) return nomes[m[1]];
  return String(tipo || 'desconhecida');
}

/* As ações vêm como lista de {action_type, value}; só algumas interessam. */
function extrairAcao(acoes, tipo) {
  if (!Array.isArray(acoes)) return 0;
  const achou = acoes.find(function (a) { return a.action_type === tipo; });
  return achou ? Number(achou.value || 0) : 0;
}

/* "[INTERESSES] Belém - PA" vira "Belém - PA": o prefixo é convenção de
   nomenclatura da conta e só polui o relatório. */
function limparPraca(nome) {
  return String(nome || 'sem praça').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
}

/* ------------------------------------------------------------------ *
 * Kommo
 * ------------------------------------------------------------------ */

/**
 * Leads criados no período, com campos personalizados e etapa.
 *
 * O filtro created_at usa timestamp Unix em segundos. O "ate" recebe o fim do
 * dia para incluir quem se candidatou à noite.
 */
/* comId: só o diagnóstico protegido por senha de meta-conversoes pede o id,
   para achar o card. O relatório público nunca recebe. */
async function buscarKommo(de, ate, comId) {
  const subdominio = process.env.KOMMO_SUBDOMAIN;
  const token = process.env.KOMMO_TOKEN;
  if (!subdominio || !token) {
    throw new Error('KOMMO_SUBDOMAIN ou KOMMO_TOKEN não configurados');
  }

  const base = `https://${subdominio}.kommo.com/api/v4`;
  const cabecalho = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json; charset=utf-8'
  };

  const desde = Math.floor(new Date(`${de}T00:00:00-03:00`).getTime() / 1000);
  const ateTs = Math.floor(new Date(`${ate}T23:59:59-03:00`).getTime() / 1000);

  const etapas = await buscarEtapas(base, cabecalho);

  const leads = [];
  for (let pagina = 1; pagina <= 20; pagina++) {
    const url = `${base}/leads?limit=250&page=${pagina}` +
      `&filter[created_at][from]=${desde}&filter[created_at][to]=${ateTs}`;
    const r = await fetch(url, { headers: cabecalho });

    /* 204 é a resposta do Kommo para "acabou a lista", não um erro. */
    if (r.status === 204) break;
    if (!r.ok) throw new Error(`Kommo: HTTP ${r.status}`);

    const corpo = await r.json();
    const lote = (corpo._embedded && corpo._embedded.leads) || [];
    if (!lote.length) break;
    leads.push(...lote);
    if (!(corpo._links && corpo._links.next)) break;
  }

  return leads.map(function (l) {
    const campos = mapearCampos(l.custom_fields_values);
    return {
      id: comId ? l.id : undefined,
      /* Nada que identifique a pessoa: só o que o relatório agrega. */
      /* Só os nomes dos campos que vieram, para o diagnóstico de grafia lá
         embaixo. Nomes, nunca valores. */
      _campos: Object.keys(campos),
      criativo: campos['UTM campaign'] || 'sem utm',
      praca: limparPraca(campos['UTM medium']),
      campanha: campos['UTM source'] || '',
      status: campos['Status da candidatura'] || 'sem status',
      classe: primeiraLetraClasse(campos['Classificação do lead']),
      pontos: Number(campos['Pontuação'] || 0),
      capital: campos['Capital próprio'] || '',
      cidade: campos['Cidade'] || '',
      /* Um lead sem UTM nao veio das campanhas: e entrada manual, indicacao
         ou outro funil. Ele existe no CRM do periodo, mas contá-lo como
         resultado de midia barateia o custo por lead artificialmente. */
      atribuido: Boolean(campos['UTM campaign'] || campos['UTM source']),
      /* Preenchidos à mão pelo time na triagem. São eles que dizem POR QUE um
         lead foi descartado -- sem isso, o relatório só sabe contar perdas.
         Continuam sendo resposta de múltipla escolha, nunca texto com nome ou
         telefone, então podem ser agregados neste endpoint, que é público. */
      territorio: campos['Assertividade território'] || '',
      persona: campos['Assertividade persona'] || '',
      motivo: campos['Motivo qualificação'] || '',
      fase_perdeu: campos['[FASE QUE PERDEU]'] || '',
      etapa: etapas[l.status_id] || 'sem etapa',
      perdido: l.status_id === 143 || /perdid|closed\s*-?\s*lost/i.test(etapas[l.status_id] || ''),
      /* Em qual landing a pessoa se cadastrou. Só o nome da página, nunca a
         URL inteira, que carrega fbclid e outros identificadores de clique. */
      pagina: paginaDe(campos['URL onde converteu'])
    };
  });
}

/* "https://franquia.vivaeventos.com.br/socio/?utm..." vira "socio"; a raiz
   do site vira "principal". Landing nova entra aqui com o nome da pasta. */
function paginaDe(url) {
  const texto = String(url || '').trim();
  if (!texto) return 'sem url';
  let caminho;
  try {
    /* Sem protocolo, o URL leria o domínio como caminho. */
    caminho = new URL(/^[a-z]+:\/\//i.test(texto) ? texto : 'https://' + texto).pathname;
  } catch (e) {
    caminho = texto.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0];
  }
  const pasta = caminho.split('/').filter(Boolean)[0];
  if (!pasta || /^index\.html?$/i.test(pasta)) return 'principal';
  return pasta.toLowerCase();
}

/* Os campos personalizados vêm como lista; o relatório pensa por nome. */
function mapearCampos(lista) {
  const fora = {};
  (lista || []).forEach(function (c) {
    const v = c.values && c.values[0];
    if (!v) return;
    fora[c.field_name] = v.value !== undefined ? v.value : v.enum_code;
  });
  return fora;
}

/* "A · Prioridade máxima" vira "A". Quem não tem classificação (contato direto
   por WhatsApp, por exemplo) entra como "WA". */
function primeiraLetraClasse(texto) {
  const t = String(texto || '').trim();
  if (!t) return 'WA';
  const m = t.match(/^([ABCD])\b/);
  return m ? m[1] : 'WA';
}

/* Mapa de status_id para nome de etapa, de todos os funis da conta. */
async function buscarEtapas(base, cabecalho) {
  const r = await fetch(`${base}/leads/pipelines`, { headers: cabecalho });
  if (!r.ok) return {};
  const corpo = await r.json();
  const funis = (corpo._embedded && corpo._embedded.pipelines) || [];
  const mapa = {};
  funis.forEach(function (f) {
    const st = (f._embedded && f._embedded.statuses) || [];
    st.forEach(function (s) { mapa[s.id] = s.name; });
  });
  return mapa;
}

/* ------------------------------------------------------------------ *
 * Cruzamento
 * ------------------------------------------------------------------ */

/**
 * Junta os dois lados e devolve só agregados.
 *
 * A chave de junção é o par criativo + praça, que é o que a UTM carrega e o
 * que o Meta expõe em ad_name + adset_name.
 */
function agregar(meta, todosOsLeads, de, ate) {
  const total = somar(meta);

  /* O relatorio mede o que a midia trouxe. Os demais ficam num contador
     separado, para ninguem achar que sumiram. */
  const leads = todosOsLeads.filter(function (l) { return l.atribuido; });
  const semAtribuicao = todosOsLeads.length - leads.length;

  const porCriativo = agrupar(meta, leads, 'criativo');
  const porPraca = agrupar(meta, leads, 'praca');

  const completos = leads.filter(function (l) { return /completo/i.test(l.status); });
  const classeA = leads.filter(function (l) { return l.classe === 'A'; });
  const classeAB = leads.filter(function (l) { return l.classe === 'A' || l.classe === 'B'; });
  const perdidos = leads.filter(function (l) { return l.perdido; });

  return {
    periodo: { de: de, ate: ate, dias: diasEntre(de, ate) },
    gerado_em: new Date().toISOString(),

    total: {
      gasto: arred(total.gasto),
      impressoes: total.impressoes,
      alcance: total.alcance,
      cliques: total.cliques,
      visitas: total.visitas,
      formularios: total.formularios,
      cadastros_meta: total.cadastros,
      leads: leads.length,
      leads_sem_atribuicao: semAtribuicao,
      completos: completos.length,
      classe_a: classeA.length,
      classe_ab: classeAB.length,
      perdidos: perdidos.length,
      ctr: pct(total.cliques, total.impressoes),
      cpc: divisao(total.gasto, total.cliques),
      cpm: total.impressoes ? arred(total.gasto / total.impressoes * 1000) : 0,
      custo_formulario: divisao(total.gasto, total.formularios),
      custo_lead: divisao(total.gasto, leads.length),
      custo_completo: divisao(total.gasto, completos.length),
      custo_classe_a: divisao(total.gasto, classeA.length),
      conversao_visita_lead: pct(leads.length, total.visitas)
    },

    criativos: porCriativo,
    pracas: porPraca,
    campanhas: agrupar(meta, leads, 'campanha'),
    classificacao: contar(leads, 'classe'),
    etapas: contar(leads, 'etapa'),
    status: contar(leads, 'status'),
    capital: contar(completos, 'capital'),
    /* Triagem do time comercial. "motivo" e "fase_perdeu" são contados só
       entre os perdidos, que é onde eles fazem sentido; território e persona
       valem para todo lead triado. Campo em branco vira "não informado", e
       um "não informado" alto é achado por si só: o funil está descartando
       lead sem registrar por quê. */
    qualificacao: {
      territorio: contar(leads, 'territorio'),
      persona: contar(leads, 'persona'),
      motivo: contar(perdidos, 'motivo'),
      fase_perdeu: contar(perdidos, 'fase_perdeu')
    },
    /* Nomes dos campos personalizados que vieram do Kommo neste período, sem
       os valores. Serve para conferir a grafia quando um campo novo entrar no
       relatório: se o nome aqui não bate com o que o código procura, o campo
       chega sempre vazio e ninguém descobre o motivo. */
    campos_do_crm: nomesDeCampos(todosOsLeads),
    /* Cidade declarada por praça anunciada: é o cruzamento que revela demanda
       fora do alvo, como Vitória apareceu em setembro. */
    cidades_por_praca: cidadesPorPraca(leads),
    /* Qualidade do lead por landing (principal, socio...), lida da URL em
       que cada um converteu. A mídia não entra aqui: o gasto por página sai
       do nome do conjunto (PAG01, PAG02), e "conjuntos" mostra esse cruzamento
       para conferir qual conjunto leva a qual página. */
    paginas: porPagina(leads, todosOsLeads),
    /* Contagens cruzadas por campanha, praça, criativo, página e situação.
       Serve aos relatórios consolidados, que precisam do resultado de cada
       praça por fase e por peça. Só UTMs e respostas de múltipla escolha,
       nunca dado pessoal. */
    cruzado: cruzar(leads, ['campanha', 'praca', 'criativo', 'pagina', 'status',
      'classe', 'etapa', 'fase_perdeu', 'territorio']),
    /* Todos os eventos que a conta registrou no periodo, por nome. Serve para
       conferir se o evento certo esta sendo lido. */
    eventos_meta: somarEventos(meta)
  };
}

function porPagina(leads, todosOsLeads) {
  const fora = {};
  const nomes = new Set(todosOsLeads.map(function (l) { return l.pagina; }));
  nomes.forEach(function (nome) {
    const meus = leads.filter(function (l) { return l.pagina === nome; });
    const completos = meus.filter(function (l) { return /completo/i.test(l.status); });
    const perdidos = meus.filter(function (l) { return l.perdido; });
    fora[nome] = {
      leads: meus.length,
      sem_atribuicao: todosOsLeads.filter(function (l) {
        return l.pagina === nome && !l.atribuido;
      }).length,
      completos: completos.length,
      perdidos: perdidos.length,
      classificacao: contar(meus, 'classe'),
      pontos_media: completos.length
        ? arred(completos.reduce(function (s, l) { return s + l.pontos; }, 0) / completos.length)
        : 0,
      status: contar(meus, 'status'),
      capital: contar(completos, 'capital'),
      etapas: contar(meus, 'etapa'),
      territorio: contar(meus, 'territorio'),
      persona: contar(meus, 'persona'),
      fase_perdeu: contar(perdidos, 'fase_perdeu'),
      conjuntos: contar(meus, 'praca'),
      criativos: contar(meus, 'criativo')
    };
  });
  return fora;
}

function agrupar(meta, leads, chave) {
  const nomes = new Set();
  meta.forEach(function (m) { nomes.add(m[chave]); });
  leads.forEach(function (l) { nomes.add(l[chave]); });

  return Array.from(nomes).map(function (nome) {
    const m = somar(meta.filter(function (x) { return x[chave] === nome; }));
    const meus = leads.filter(function (x) { return x[chave] === nome; });
    const a = meus.filter(function (x) { return x.classe === 'A'; }).length;
    return {
      nome: nome,
      gasto: arred(m.gasto),
      impressoes: m.impressoes,
      cliques: m.cliques,
      visitas: m.visitas,
      formularios: m.formularios,
      custo_formulario: divisao(m.gasto, m.formularios),
      ctr: pct(m.cliques, m.impressoes),
      cpm: m.impressoes ? arred(m.gasto / m.impressoes * 1000) : 0,
      leads: meus.length,
      completos: meus.filter(function (x) { return /completo/i.test(x.status); }).length,
      classe_a: a,
      classe_ab: meus.filter(function (x) { return x.classe === 'A' || x.classe === 'B'; }).length,
      custo_lead: divisao(m.gasto, meus.length),
      custo_classe_a: divisao(m.gasto, a)
    };
  }).sort(function (x, y) { return y.gasto - x.gasto; });
}

function cruzar(leads, chaves) {
  const fora = {};
  leads.forEach(function (l) {
    const k = chaves.map(function (c) { return l[c] || ''; }).join('');
    fora[k] = (fora[k] || 0) + 1;
  });
  return Object.keys(fora).map(function (k) {
    const linha = { n: fora[k] };
    k.split('').forEach(function (v, i) { linha[chaves[i]] = v; });
    return linha;
  });
}

function cidadesPorPraca(leads) {
  const fora = {};
  leads.forEach(function (l) {
    const p = l.praca || 'sem praça';
    let c = (l.cidade || 'não informada').trim();
    /* Campo livre: há quem digite e-mail ou telefone aqui. Isso não pode sair
       num agregado público. */
    if (/@|\d{4}/.test(c)) c = 'inválida';
    fora[p] = fora[p] || {};
    fora[p][c] = (fora[p][c] || 0) + 1;
  });
  return fora;
}

function somarEventos(linhas) {
  const fora = {};
  linhas.forEach(function (l) {
    Object.keys(l.acoes || {}).forEach(function (k) {
      fora[k] = (fora[k] || 0) + l.acoes[k];
    });
  });
  return fora;
}

function somar(linhas) {
  return linhas.reduce(function (s, l) {
    s.gasto += l.gasto; s.impressoes += l.impressoes;
    s.alcance += l.alcance; s.cliques += l.cliques; s.visitas += l.visitas;
    s.formularios += (l.formularios || 0);
    s.cadastros += (l.cadastros || 0);
    return s;
  }, { gasto: 0, impressoes: 0, alcance: 0, cliques: 0, visitas: 0, formularios: 0, cadastros: 0 });
}

/* Só os nomes, nunca os valores: diagnóstico de grafia, não de conteúdo. */
function nomesDeCampos(lista) {
  const vistos = {};
  (lista || []).forEach(function (l) {
    (l._campos || []).forEach(function (nome) { vistos[nome] = true; });
  });
  return Object.keys(vistos).sort();
}

function contar(lista, chave) {
  const fora = {};
  lista.forEach(function (l) {
    const v = l[chave] || 'não informado';
    fora[v] = (fora[v] || 0) + 1;
  });
  return fora;
}

/* Divisões por zero aparecem o tempo todo aqui (criativo sem lead, praça sem
   clique). Devolver 0 evita NaN e Infinity no JSON. */
function divisao(a, b) { return b ? arred(a / b) : 0; }
function pct(a, b) { return b ? arred(a / b * 100) : 0; }
function arred(n) { return Math.round(n * 100) / 100; }

function diasEntre(de, ate) {
  const ms = new Date(ate + 'T00:00:00Z') - new Date(de + 'T00:00:00Z');
  return Math.round(ms / 86400000) + 1;
}

/* ------------------------------------------------------------------ *
 * Período
 * ------------------------------------------------------------------ */

/** AAAA-MM-DD no fuso de Brasília, que é o fuso em que a operação pensa. */
function hojeBR(deslocamentoDias) {
  const agora = new Date(Date.now() - 3 * 3600 * 1000);
  if (deslocamentoDias) agora.setUTCDate(agora.getUTCDate() + deslocamentoDias);
  return agora.toISOString().slice(0, 10);
}

/** Valida AAAA-MM-DD e recusa o resto, para não repassar lixo às APIs. */
function dataValida(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    !isNaN(new Date(s + 'T00:00:00Z').getTime());
}

async function montarRelatorio(de, ate) {
  /* Em paralelo: são duas APIs independentes e a função tem tempo limitado. */
  /* Se a Meta falhar (token vencido ou bloqueado), o Kommo ainda vale: o
     relatório sai com a mídia zerada e um aviso, e os números de mídia podem
     vir do CSV exportado do Gerenciador de Anúncios. */
  let avisoMeta = null;
  const [meta, leads] = await Promise.all([
    buscarMeta(de, ate).catch(function (e) { avisoMeta = e.message; return []; }),
    buscarKommo(de, ate)
  ]);
  const rel = agregar(meta, leads, de, ate);
  if (avisoMeta) rel.aviso_meta = avisoMeta;
  return rel;
}

module.exports = {
  montarRelatorio: montarRelatorio,
  buscarMeta: buscarMeta,
  buscarKommo: buscarKommo,
  agregar: agregar,
  hojeBR: hojeBR,
  dataValida: dataValida
};
