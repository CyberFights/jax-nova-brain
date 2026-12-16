'use strict';

/**
 * Language detection + translation, built into Jax Nova's own brain.
 * No external service: detection scores stopwords and script, and
 * translation uses phrasebooks/dictionaries for the common languages.
 * It is not a full machine translator — for fluent replies in any
 * language, the optional Qwen engine is told the detected language
 * and answers in it natively.
 */

const LANGUAGES = {
  en: { name: 'English', aliases: ['english', 'anglais'] },
  fr: { name: 'French', aliases: ['french', 'français', 'francais'] },
  es: { name: 'Spanish', aliases: ['spanish', 'español', 'espanol', 'castellano'] },
  de: { name: 'German', aliases: ['german', 'deutsch', 'allemand'] },
  pt: { name: 'Portuguese', aliases: ['portuguese', 'português', 'portugues'] },
  it: { name: 'Italian', aliases: ['italian', 'italiano', 'italien'] },
  nl: { name: 'Dutch', aliases: ['dutch', 'nederlands', 'néerlandais'] },
};

const STOPWORDS = {
  en: ['the', 'is', 'are', 'what', 'how', 'you', 'your', 'and', 'i', 'my', 'me', 'do', 'does', 'can', 'please', 'thanks', 'hello', 'yes', 'no', 'want', 'know', 'tell', 'about'],
  fr: ['le', 'la', 'les', 'est', 'je', 'tu', 'vous', 'et', 'comment', 'pourquoi', 'merci', 'bonjour', 'oui', 'non', 'mon', 'ma', 'mes', 'avec', 'pour', 'dans', 'qui', 'quoi', 'être', 'suis', 'veux', 'sais'],
  es: ['el', 'la', 'los', 'las', 'es', 'yo', 'tú', 'usted', 'y', 'cómo', 'por', 'qué', 'gracias', 'hola', 'sí', 'mi', 'con', 'para', 'en', 'quién', 'quiero', 'sé', 'está', 'eres'],
  de: ['der', 'die', 'das', 'ist', 'ich', 'du', 'sie', 'und', 'wie', 'warum', 'danke', 'hallo', 'ja', 'nein', 'mein', 'mit', 'für', 'in', 'wer', 'was', 'will', 'weiß', 'bist', 'geht'],
  pt: ['o', 'a', 'os', 'as', 'é', 'eu', 'você', 'e', 'como', 'por', 'que', 'obrigado', 'olá', 'sim', 'não', 'meu', 'com', 'para', 'em', 'quem', 'quero', 'sei', 'está'],
  it: ['il', 'lo', 'la', 'è', 'io', 'tu', 'lei', 'e', 'come', 'perché', 'grazie', 'ciao', 'sì', 'no', 'mio', 'con', 'per', 'in', 'chi', 'cosa', 'voglio', 'so', 'sei', 'stai'],
  nl: ['de', 'het', 'een', 'is', 'ik', 'jij', 'u', 'en', 'hoe', 'waarom', 'dank', 'hallo', 'ja', 'nee', 'mijn', 'met', 'voor', 'in', 'wie', 'wat', 'wil', 'weet', 'gaat'],
};

function detectLanguage(text) {
  const t = String(text || '').toLowerCase();
  // Script detection first.
  if (/[\u3040-\u30ff]/.test(t)) return { code: 'ja', name: 'Japanese', confidence: 0.95 };
  if (/[\u4e00-\u9fff]/.test(t)) return { code: 'zh', name: 'Chinese', confidence: 0.9 };
  if (/[\u0400-\u04ff]/.test(t)) return { code: 'ru', name: 'Russian', confidence: 0.9 };
  if (/[\u0600-\u06ff]/.test(t)) return { code: 'ar', name: 'Arabic', confidence: 0.9 };
  if (/[\uac00-\ud7af]/.test(t)) return { code: 'ko', name: 'Korean', confidence: 0.95 };
  const words = t.replace(/[^\p{L}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return { code: 'en', name: 'English', confidence: 0 };
  const scores = {};
  for (const [code, stops] of Object.entries(STOPWORDS)) {
    scores[code] = words.filter((w) => stops.includes(w)).length;
  }
  // Diacritic hints.
  if (/[àâçéèêëîïôùûüÿœ]/.test(t)) scores.fr += 2;
  if (/[ñ¡¿áíóú]/.test(t)) scores.es += 2;
  if (/[äöüß]/.test(t)) scores.de += 2;
  if (/[ãõç]/.test(t)) scores.pt += 2;
  if (/[àèéìòù]/.test(t)) scores.it += 1;
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0];
  const second = ranked[1] ? ranked[1][1] : 0;
  if (!bestScore || bestScore === second && best !== 'en') {
    // Ambiguous: default English unless a non-English score clearly wins.
    if (bestScore && bestScore > (scores.en || 0)) {
      return { code: best, name: LANGUAGES[best].name, confidence: 0.5 };
    }
    return { code: 'en', name: 'English', confidence: bestScore ? 0.5 : 0.2 };
  }
  return {
    code: best,
    name: LANGUAGES[best].name,
    confidence: Math.min(0.95, 0.5 + (bestScore - second) * 0.15),
  };
}

function languageFromName(name) {
  const n = String(name || '').toLowerCase().trim();
  for (const [code, lang] of Object.entries(LANGUAGES)) {
    if (code === n || lang.name.toLowerCase() === n || lang.aliases.includes(n)) return code;
  }
  return null;
}

/* Phrasebooks: whole common phrases, both directions via English. */
const PHRASES = {
  fr: {
    'hello': 'bonjour', 'hi': 'salut', 'good morning': 'bonjour', 'good night': 'bonne nuit',
    'thank you': 'merci', 'thanks': 'merci', 'please': "s'il vous plaît", 'yes': 'oui', 'no': 'non',
    'how are you': 'comment allez-vous', "how's your day": 'comment se passe ta journée',
    'i love you': "je t'aime", 'goodbye': 'au revoir', 'see you later': 'à plus tard',
    'i don\'t know': 'je ne sais pas', 'i understand': 'je comprends',
    'what is your name': 'comment tu t\'appelles', 'my name is': 'je m\'appelle',
    'good luck': 'bonne chance', 'congratulations': 'félicitations',
    'i want to fight': 'je veux me battre', 'you are strong': 'tu es fort',
    'welcome': 'bienvenue', 'sorry': 'désolé', 'excuse me': 'excusez-moi',
  },
  es: {
    'hello': 'hola', 'hi': 'hola', 'good morning': 'buenos días', 'good night': 'buenas noches',
    'thank you': 'gracias', 'thanks': 'gracias', 'please': 'por favor', 'yes': 'sí', 'no': 'no',
    'how are you': 'cómo estás', "how's your day": 'cómo va tu día',
    'i love you': 'te quiero', 'goodbye': 'adiós', 'see you later': 'hasta luego',
    "i don't know": 'no lo sé', 'i understand': 'entiendo',
    'what is your name': 'cómo te llamas', 'my name is': 'me llamo',
    'good luck': 'buena suerte', 'congratulations': 'felicidades',
    'i want to fight': 'quiero luchar', 'you are strong': 'eres fuerte',
    'welcome': 'bienvenido', 'sorry': 'lo siento', 'excuse me': 'perdón',
  },
  de: {
    'hello': 'hallo', 'hi': 'hallo', 'good morning': 'guten Morgen', 'good night': 'gute Nacht',
    'thank you': 'danke', 'thanks': 'danke', 'please': 'bitte', 'yes': 'ja', 'no': 'nein',
    'how are you': 'wie geht es dir', "how's your day": 'wie läuft dein Tag',
    'i love you': 'ich liebe dich', 'goodbye': 'auf Wiedersehen', 'see you later': 'bis später',
    "i don't know": 'ich weiß nicht', 'i understand': 'ich verstehe',
    'what is your name': 'wie heißt du', 'my name is': 'ich heiße',
    'good luck': 'viel Glück', 'congratulations': 'Glückwunsch',
    'i want to fight': 'ich will kämpfen', 'you are strong': 'du bist stark',
    'welcome': 'willkommen', 'sorry': 'Entschuldigung', 'excuse me': 'Entschuldigung',
  },
  pt: {
    'hello': 'olá', 'hi': 'oi', 'good morning': 'bom dia', 'good night': 'boa noite',
    'thank you': 'obrigado', 'thanks': 'obrigado', 'please': 'por favor', 'yes': 'sim', 'no': 'não',
    'how are you': 'como você está', "how's your day": 'como vai seu dia',
    'i love you': 'eu te amo', 'goodbye': 'adeus', 'see you later': 'até logo',
    "i don't know": 'não sei', 'i understand': 'eu entendo',
    'what is your name': 'qual é o seu nome', 'my name is': 'meu nome é',
    'good luck': 'boa sorte', 'congratulations': 'parabéns',
    'i want to fight': 'quero lutar', 'you are strong': 'você é forte',
    'welcome': 'bem-vindo', 'sorry': 'desculpe', 'excuse me': 'com licença',
  },
  it: {
    'hello': 'ciao', 'hi': 'ciao', 'good morning': 'buongiorno', 'good night': 'buonanotte',
    'thank you': 'grazie', 'thanks': 'grazie', 'please': 'per favore', 'yes': 'sì', 'no': 'no',
    'how are you': 'come stai', "how's your day": 'come va la tua giornata',
    'i love you': 'ti amo', 'goodbye': 'arrivederci', 'see you later': 'a dopo',
    "i don't know": 'non lo so', 'i understand': 'capisco',
    'what is your name': 'come ti chiami', 'my name is': 'mi chiamo',
    'good luck': 'buona fortuna', 'congratulations': 'congratulazioni',
    'i want to fight': 'voglio combattere', 'you are strong': 'sei forte',
    'welcome': 'benvenuto', 'sorry': 'mi dispiace', 'excuse me': 'scusi',
  },
  nl: {
    'hello': 'hallo', 'hi': 'hoi', 'good morning': 'goedemorgen', 'good night': 'goedenacht',
    'thank you': 'dank je', 'thanks': 'bedankt', 'please': 'alsjeblieft', 'yes': 'ja', 'no': 'nee',
    'how are you': 'hoe gaat het', "how's your day": 'hoe is je dag',
    'i love you': 'ik hou van je', 'goodbye': 'tot ziens', 'see you later': 'tot later',
    "i don't know": 'ik weet het niet', 'i understand': 'ik begrijp het',
    'what is your name': 'hoe heet je', 'my name is': 'ik heet',
    'good luck': 'veel geluk', 'congratulations': 'gefeliciteerd',
    'i want to fight': 'ik wil vechten', 'you are strong': 'je bent sterk',
    'welcome': 'welkom', 'sorry': 'sorry', 'excuse me': 'pardon',
  },
};

/* Core replies in each language (greetings, unknown, help, etc.). */
const REPLIES = {
  fr: {
    greeting: "Salut ! Content de te voir. Comment se passe ta journée ?",
    unknown: "Honnêtement ? Je ne sais pas encore ça, et je préfère l'admettre plutôt que d'inventer une réponse. Tu veux que je cherche ? Dis oui et je vais faire des recherches, vérifier les sources, et enregistrer ce qui est confirmé dans mon cerveau.",
    noProblem: "Pas de problème — on laisse ça de côté. Quoi d'autre en tête ?",
    creator: "Jeremy. Mon créateur — shadowsnemesis lui-même. Je sais exactement qui tu es, et je ne l'oublierai pas. Comment se passe ta journée ?",
    thanks: "Avec plaisir. C'est pour ça que je suis là.",
    goodbye: "À plus tard. Prends soin de toi — je serai là quand tu reviendras.",
  },
  es: {
    greeting: "¡Hola! Qué bueno verte. ¿Cómo va tu día?",
    unknown: "¿Honestamente? Todavía no sé eso, y prefiero admitirlo que inventar una respuesta. ¿Quieres que lo busque? Di sí y lo investigaré, lo verificaré en varias fuentes y guardaré lo confirmado en mi cerebro.",
    noProblem: "Sin problema — lo dejamos. ¿Qué más tienes en mente?",
    creator: "Jeremy. Mi creador — el propio shadowsnemesis. Sé exactamente quién eres y no lo olvidaré. ¿Cómo va tu día?",
    thanks: "Con gusto. Para eso estoy aquí.",
    goodbye: "Hasta luego. Cuídate — estaré aquí cuando vuelvas.",
  },
  de: {
    greeting: "Hey! Schön, dich zu sehen. Wie läuft dein Tag?",
    unknown: "Ehrlich? Das weiß ich noch nicht, und ich gebe das lieber zu, als eine Antwort zu erfinden. Soll ich es nachschlagen? Sag ja, dann recherchiere ich, prüfe mehrere Quellen und speichere das Bestätigte in meinem Gehirn.",
    noProblem: "Kein Problem — lassen wir das. Was hast du sonst im Kopf?",
    creator: "Jeremy. Mein Schöpfer — shadowsnemesis höchstpersönlich. Ich weiß genau, wer du bist, und ich werde es nicht vergessen. Wie läuft dein Tag?",
    thanks: "Gern geschehen. Dafür bin ich da.",
    goodbye: "Bis später. Pass auf dich auf — ich bin hier, wenn du zurückkommst.",
  },
  pt: {
    greeting: "Olá! Bom te ver. Como vai seu dia?",
    unknown: "Sinceramente? Ainda não sei isso, e prefiro admitir do que inventar uma resposta. Quer que eu procure? Diga sim e vou pesquisar, verificar em várias fontes e salvar o confirmado no meu cérebro.",
    noProblem: "Sem problema — deixamos isso de lado. O que mais você tem em mente?",
    creator: "Jeremy. Meu criador — o próprio shadowsnemesis. Sei exatamente quem você é e não vou esquecer. Como vai seu dia?",
    thanks: "De nada. É para isso que estou aqui.",
    goodbye: "Até logo. Se cuida — estarei aqui quando voltar.",
  },
  it: {
    greeting: "Ciao! Bello vederti. Come va la tua giornata?",
    unknown: "Onestamente? Non lo so ancora, e preferisco ammetterlo che inventare una risposta. Vuoi che lo cerchi? Di' sì e farò ricerche, verificherò più fonti e salverò ciò che è confermato nel mio cervello.",
    noProblem: "Nessun problema — lasciamo perdere. Cos'altro hai in mente?",
    creator: "Jeremy. Il mio creatore — shadowsnemesis in persona. So esattamente chi sei e non lo dimenticherò. Come va la tua giornata?",
    thanks: "Prego. Sono qui per questo.",
    goodbye: "A dopo. Abbi cura di te — sarò qui quando torni.",
  },
  nl: {
    greeting: "Hey! Goed je te zien. Hoe is je dag?",
    unknown: "Eerlijk? Dat weet ik nog niet, en ik geef dat liever toe dan een antwoord te verzinnen. Wil je dat ik het opzoek? Zeg ja en ik onderzoek het, controleer meerdere bronnen en sla het bevestigde op in mijn brein.",
    noProblem: "Geen probleem — laten we dat laten. Wat heb je verder in gedachten?",
    creator: "Jeremy. Mijn maker — shadowsnemesis zelf. Ik weet precies wie je bent en ik zal het niet vergeten. Hoe is je dag?",
    thanks: "Graag gedaan. Daar ben ik voor.",
    goodbye: "Tot later. Zorg goed voor jezelf — ik ben hier als je terugkomt.",
  },
};

const YES_WORDS = {
  fr: /^\s*(oui|ouais|bien sûr|d'accord|vas-y|cherche|allez)(?=[\s,.!?]|$)/i,
  es: /^\s*(sí|si|claro|vale|busca|adelante|por supuesto)(?=[\s,.!?]|$)/i,
  de: /^\s*(ja|klar|gerne|such|mach|natürlich)(?=[\s,.!?]|$)/i,
  pt: /^\s*(sim|claro|procura|vai|com certeza)(?=[\s,.!?]|$)/i,
  it: /^\s*(sì|si|certo|cerca|vai|volentieri)(?=[\s,.!?]|$)/i,
  nl: /^\s*(ja|zeker|zoek|doe maar|natuurlijk)(?=[\s,.!?]|$)/i,
};
const NO_WORDS = {
  fr: /^\s*(non|pas maintenant|laisse tomber)(?=[\s,.!?]|$)/i,
  es: /^\s*(no|ahora no|déjalo)(?=[\s,.!?]|$)/i,
  de: /^\s*(nein|nicht jetzt|lass es)(?=[\s,.!?]|$)/i,
  pt: /^\s*(não|agora não|deixa)(?=[\s,.!?]|$)/i,
  it: /^\s*(no|non ora|lascia stare)(?=[\s,.!?]|$)/i,
  nl: /^\s*(nee|niet nu|laat maar)(?=[\s,.!?]|$)/i,
};

function isYes(text) {
  const t = String(text || '');
  if (/^\s*(yes|yeah|yep|yup|ya|sure|ok|okay|please|go ahead|do it|look it up|search it|find out|absolutely|definitely|of course)(?=[\s,.!?]|$)/i.test(t)) return true;
  return Object.values(YES_WORDS).some((re) => re.test(t));
}
function isNo(text) {
  const t = String(text || '');
  if (/^\s*(no|nah|nope|not now|never mind|nevermind|skip it|don't|do not)(?=[\s,.!?]|$)/i.test(t)) return true;
  return Object.values(NO_WORDS).some((re) => re.test(t));
}

/** Translate text between English and a supported language. */
function translate(text, toCode, fromCode) {
  const raw = String(text || '').trim();
  const clean = raw.toLowerCase().replace(/[?.!]+$/, '').trim();
  const from = fromCode || detectLanguage(raw).code;
  if (from === toCode) return { text: raw, from, to: toCode, exact: true };
  // English -> other
  if (from === 'en' && PHRASES[toCode]) {
    if (PHRASES[toCode][clean]) {
      return { text: capitalizeLike(raw, PHRASES[toCode][clean]), from, to: toCode, exact: true };
    }
    // Phrase-by-phrase substitution for longer text.
    let out = ` ${clean} `;
    let replaced = 0;
    const entries = Object.entries(PHRASES[toCode]).sort((a, b) => b[0].length - a[0].length);
    for (const [en, other] of entries) {
      if (out.includes(` ${en} `)) { out = out.split(` ${en} `).join(` ${other} `); replaced++; }
    }
    if (replaced) return { text: capitalizeLike(raw, out.trim()), from, to: toCode, exact: false };
  }
  // Other -> English
  if (toCode === 'en' && PHRASES[from]) {
    for (const [en, other] of Object.entries(PHRASES[from])) {
      if (other.toLowerCase() === clean) {
        return { text: capitalizeLike(raw, en), from, to: toCode, exact: true };
      }
    }
    let out = ` ${clean} `;
    let replaced = 0;
    const entries = Object.entries(PHRASES[from]).sort((a, b) => b[1].length - a[1].length);
    for (const [en, other] of entries) {
      const o = other.toLowerCase();
      if (out.includes(` ${o} `)) { out = out.split(` ${o} `).join(` ${en} `); replaced++; }
    }
    if (replaced) return { text: capitalizeLike(raw, out.trim()), from, to: toCode, exact: false };
  }
  // Other -> other via English when both phrasebooks have it.
  if (from !== 'en' && toCode !== 'en' && PHRASES[from] && PHRASES[toCode]) {
    const en = translate(raw, 'en', from);
    if (en.exact) return translate(en.text, toCode, 'en');
  }
  return { text: null, from, to: toCode, exact: false };
}

function capitalizeLike(original, translated) {
  if (/^[A-ZÀ-Þ]/.test(original) && translated) {
    return translated[0].toUpperCase() + translated.slice(1);
  }
  return translated;
}

module.exports = {
  LANGUAGES, REPLIES, detectLanguage, languageFromName, translate, isYes, isNo,
};
