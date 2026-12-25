// Calls in another language (docs/launch/call-languages.md). Everything a language needs is here: what tells the models to
// speak it, the readbacks and questions the app words itself, and the closed lists the user's yes, no and goodbye are read
// with. A call in English has no language (`undefined`) and nothing here touches it.
//
// Safety rests on one rule. The checks that guard an action (`agrees`, `endsWithGoodbye`, …) read English, so in another
// language they are given `heardAs(language, what was said)`:
// - a turn made up of nothing but phrases on the language's lists becomes the English for it ("Ja, schick es ab" is
//   "Yes, send it.");
// - anything else is passed on with its English-looking words of agreement disarmed ("Okay, send den ikke"), so no check
//   can read a yes in it. A no that isn't on a list is still not a yes: nothing is sent.
// What the voice said is checked in the language too (`toldIn`, `asksKeptIn`): a yes counts only once the voice has said
// the right verb and the thread's whole name, and asked the app's own question.
// Pure: only words in and out.
import type { Claim, Said } from "./claims.ts";

export const CALL_LANGUAGES = ["ar", "da", "de", "es", "fr", "hi", "it", "ja", "ko", "nb", "nl", "pl", "pt-BR", "sl", "sv", "tr", "zh"] as const;
export type CallLanguage = (typeof CALL_LANGUAGES)[number];

/** The phone's `language` ("de", "de-AT", "pt"), or undefined for English and any code not offered: English. */
export function callLanguageOf(v: unknown): CallLanguage | undefined {
  if (typeof v !== "string") return undefined;
  const base = v.toLowerCase().replaceAll("_", "-").split("-")[0];
  const code = base === "no" || base === "nn" ? "nb" : base; // Norwegian, however a phone says it.
  return CALL_LANGUAGES.find((l) => l.toLowerCase().split("-")[0] === code);
}

/** The changes a readback names. `settle_subagents` and sends set up for later aren't here: they wait for a tap. */
type Act = "send" | "start" | "archive" | "settle" | "unsettle" | "snooze" | "stop";
const ACT_OF: Record<string, Act> = { follow_up: "send", start_work: "start", archive: "archive", settle: "settle", unsettle: "unsettle", snooze: "snooze", stop: "stop" };

type Words = {
  /** Its English name, for the models' instructions. */
  name: string;
  tone: string;
  /** Written without spaces between words, or with spaces that come and go in transcripts: matched with none. */
  tight?: true;
  /** What the user says, as whole phrases (`parse`). Whatever could also mean no ("大丈夫です", "c'est bon") is left out of `yes`. */
  yes: string[];
  go: string[];
  act: Partial<Record<Act, string[]>>;
  filler: string[];
  no: string[];
  /** A no that also asks to wait or stay on the call. */
  wait: string[];
  keep: string[];
  hold: string[];
  hangUp: string[];
  stop: string[];
  hello: string[];
  bye: string[];
  /** Also a hello: a goodbye only after other words ("Grazie, ciao"). */
  byeAfter: string[];
  /** Also a time to put something off to ("Stell ihn zurück bis morgen"): a goodbye only after a sentence, a yes or thanks. */
  byeWhen: string[];
  /** Before a goodbye, someone else is saying it ("sag Tschüss"). */
  say: string[];
  /** Words that make a message mean its opposite: each must be heard in a readback. */
  not: string[];
  /** Where a word itself can carry the no. */
  notIn?: RegExp;
  /** The verb of each change as the voice may say it, in a readback or a question. */
  verb: Record<Act, RegExp>;
  thread(name: string, project: string): string;
  readback: {
    send(to: string, message: string): string;
    /** Words of the user's own, dictated or kept, already heard back on the phone. */
    sendOwn(to: string, words: number): string;
    start(where: string, message: string): string;
    startOwn(where: string, words: number): string;
    archive(threads: string): string;
    settle(threads: string): string;
    unsettle(threads: string): string;
    stop(threads: string): string;
    snooze(threads: string, until: string): string;
  };
  ask: string;
  askKeep: string;
  askReply(name: string): string;
  askStart(project: string): string;
  /** What the voice says it has done, by claim; and the words that make a sentence no claim (not, will, when, ready to). */
  done: Partial<Record<Claim, RegExp>>;
  notDone: RegExp;
};

const comma = (name: string, project: string, into: string) => (project ? `${name}, ${into} ${project}` : name);

const WORDS: Record<CallLanguage, Words> = {
  de: {
    name: "German", tone: "Address the user as du.",
    yes: ["ja", "jo", "jep", "jawohl", "klar", "na klar", "genau", "ok", "okay", "in ordnung", "passt", "gerne", "gern", "sicher", "auf jeden fall", "unbedingt", "einverstanden", "stimmt", "richtig", "perfekt", "super"],
    go: ["mach das", "mach es", "mach's", "mach mal", "mach's so", "leg los", "tu das", "nur zu", "weiter", "bestätigt", "ich bestätige"],
    act: {
      send: ["schick es ab", "schick es", "schick's ab", "schick's", "schick ab", "schick sie ab", "schick sie", "schick das ab", "schick das", "schicke es ab", "schicke es", "schicke sie ab", "schick die nachricht ab", "schick die nachricht", "schick die antwort ab", "schick die antwort", "abschicken", "absenden", "senden", "sende es", "sende sie", "sende das", "kannst du abschicken", "kannst du schicken"],
      start: ["starte es", "starte ihn", "starte das", "starte den thread", "starten", "start ihn"],
      archive: ["archiviere es", "archiviere ihn", "archiviere das", "archiviere den thread", "archivier es", "archivier ihn", "archivieren"],
      stop: ["stopp ihn", "stoppe ihn", "stopp es", "stoppe es", "halt ihn an", "stoppen", "anhalten"],
    },
    filler: ["bitte", "danke", "danke dir", "jetzt", "gleich", "mal", "ruhig", "so", "äh", "ähm", "also", "dann", "gut", "und"],
    no: ["nein", "nee", "ne", "nö", "nein danke", "lass das", "lass es", "lass das lieber", "lass es lieber", "lass mal", "doch nicht", "noch nicht", "lieber nicht", "bitte nicht", "nicht", "auf keinen fall", "abbrechen", "brich ab", "vergiss es", "schick es nicht ab", "schick es nicht", "nicht abschicken", "nicht schicken", "nicht senden", "mach das nicht", "tu das nicht", "mach es nicht"],
    wait: ["warte", "warte mal", "moment", "einen moment", "moment mal", "augenblick", "nicht auflegen", "leg nicht auf", "bleib dran"],
    keep: ["für später", "für später aufheben", "heb es für später auf", "heb sie für später auf", "heb es auf", "heb sie auf", "später", "aufheben", "behalt es", "behalte es", "speicher es", "speichere es", "nicht jetzt", "jetzt nicht"],
    hold: ["pause", "mach pause", "mach eine pause", "mach bitte eine pause", "mach bitte pause", "pausiere", "pausieren", "pausier den anruf", "in die warteschleife"],
    hangUp: ["leg auf", "leg bitte auf", "auflegen", "du kannst auflegen", "beende den anruf", "beende das gespräch", "anruf beenden", "gespräch beenden"],
    stop: ["stopp", "stop", "halt", "hör auf", "sei still", "ruhe", "still", "psst"],
    hello: ["hallo", "hi", "hey", "moin", "guten morgen", "guten tag", "guten abend", "bist du da", "bist du noch da", "hörst du mich", "kannst du mich hören"],
    bye: ["tschüss", "tschüß", "tschüssi", "tschau", "ciao", "auf wiedersehen", "auf wiederhören", "bis dann", "bis bald", "mach's gut"],
    byeAfter: [],
    byeWhen: ["bis später", "bis morgen"],
    say: ["sag", "sage", "sagt", "sagte", "sagen", "gesagt", "schreib", "schreibe", "kein", "ein"],
    not: ["nicht", "kein", "keine", "keinen", "keiner", "keinem", "nie", "niemals", "ohne", "nichts"],
    verb: { send: /schick|send/, start: /start|beginn/, archive: /archiv/, settle: /fertig|erledig|abschlie/, unsettle: /öffne|öffnen/, snooze: /zurückstell|stelle\b|verschieb/, stop: /stopp|anhalt/ },
    thread: (n, p) => comma(n, p, "in"),
    readback: {
      send: (to, m) => `Ich schicke diese Nachricht an ${to}: „${m}“`,
      sendOwn: (to, n) => `Ich schicke deine Antwort an ${to}. Sie hat ${n} ${n === 1 ? "Wort" : "Wörter"}.`,
      start: (w, m) => `Ich starte einen neuen Thread in ${w} mit dieser Nachricht: „${m}“`,
      startOwn: (w, n) => `Ich starte einen neuen Thread in ${w} mit deinem Text. Er hat ${n} ${n === 1 ? "Wort" : "Wörter"}.`,
      archive: (t) => `Ich archiviere ${t}.`, settle: (t) => `Ich markiere als fertig: ${t}.`, unsettle: (t) => `Ich öffne wieder: ${t}.`, stop: (t) => `Ich stoppe ${t}.`,
      snooze: (t, u) => `Ich stelle zurück bis ${u}: ${t}.`,
    },
    ask: "Soll ich das machen?", askKeep: "Jetzt schicken oder für später aufheben?",
    askReply: (n) => `Soll ich deine Antwort an ${n} jetzt schicken oder für später aufheben?`,
    askStart: (p) => `Soll ich den neuen Thread in ${p} jetzt starten oder für später aufheben?`,
    done: { sent: /\b(?:gesendet|geschickt|abgeschickt|verschickt|abgesendet)\b/, started: /\bgestartet\b/, archived: /\barchiviert\b/, settled: /\bals fertig markiert\b/, snoozed: /\bzurückgestellt\b/, stopped: /\b(?:gestoppt|angehalten)\b/ },
    notDone: /\b(?:nicht|nichts|kein\w*|nie|noch|wird|werde|werden|soll|sollen|kann|wenn|sobald|bevor|nachdem|möchte\w*|würde\w*|bereit|schon|bereits|vorhin)\b/,
  },
  da: {
    name: "Danish", tone: "Address the user as du.",
    yes: ["ja", "jo", "jep", "ja tak", "ok", "okay", "selvfølgelig", "klart", "fint", "det er fint", "det er i orden", "helt sikkert", "gerne", "meget gerne", "præcis", "det er rigtigt", "lyder godt", "det lyder godt", "perfekt", "super"],
    go: ["gør det", "gør det bare", "bare gør det", "kør", "kør bare", "kør på", "fortsæt", "det må du gerne", "jeg bekræfter"],
    act: {
      send: ["send den", "send det", "send", "send beskeden", "send svaret", "send den af sted", "send den afsted", "bare send den", "send bare", "du må gerne sende den", "du må godt sende den"],
      start: ["start den", "start det", "start tråden", "start", "sæt den i gang", "sæt det i gang", "sæt i gang"],
      archive: ["arkivér den", "arkiver den", "arkivér det", "arkiver det", "arkivér", "arkiver", "arkivér tråden", "arkiver tråden", "arkivere den"],
      stop: ["stop den", "stop tråden", "stands den"],
    },
    filler: ["tak", "mange tak", "bare", "nu", "så", "øh", "øhm", "lige", "venligst", "og"],
    no: ["nej", "nej tak", "niks", "lad være", "lad være med det", "gør det ikke", "ikke", "ikke endnu", "hellere ikke", "helst ikke", "lad det være", "annuller", "annullér", "fortryd", "glem det", "send den ikke", "send det ikke", "ikke send den"],
    wait: ["vent", "vent lidt", "vent lige", "et øjeblik", "lige et øjeblik", "ikke læg på", "læg ikke på", "bliv hængende"],
    keep: ["gem den", "gem det", "gem den til senere", "gem det til senere", "til senere", "senere", "ikke nu", "gem den i kladder"],
    hold: ["pause", "hold pause", "sæt på pause", "sæt opkaldet på pause", "sæt mig på hold"],
    hangUp: ["læg på", "du kan godt lægge på", "du kan lægge på", "du må gerne lægge på", "afslut opkaldet", "slut opkaldet", "afslut samtalen"],
    stop: ["stop", "stop nu", "ti stille", "stille", "hold op"],
    hello: ["hej", "hallo", "halløj", "goddag", "godmorgen", "god morgen", "god aften", "godaften", "er du der", "kan du høre mig"],
    bye: ["farvel", "hej hej", "vi ses", "vi tales ved", "vi tales", "vi snakkes", "vi snakkes ved", "ha det", "ha det godt", "hav en god dag"],
    byeAfter: ["hej"],
    byeWhen: [],
    say: ["sig", "siger", "sige", "sagde", "sagt", "skriv", "et", "intet"],
    not: ["ikke", "ingen", "intet", "aldrig", "uden", "ej"],
    verb: { send: /send/, start: /start|sæt\w* i gang/, archive: /arkiv/, settle: /færdig/, unsettle: /åbn/, snooze: /udsæt|udskyd/, stop: /stop|stands/ },
    thread: (n, p) => comma(n, p, "i"),
    readback: {
      send: (to, m) => `Jeg sender denne besked til ${to}: "${m}"`,
      sendOwn: (to, n) => `Jeg sender dit svar til ${to}. Det er på ${n} ord.`,
      start: (w, m) => `Jeg starter en ny tråd i ${w} med denne besked: "${m}"`,
      startOwn: (w, n) => `Jeg starter en ny tråd i ${w} med din tekst. Den er på ${n} ord.`,
      archive: (t) => `Jeg arkiverer ${t}.`, settle: (t) => `Jeg markerer som færdig: ${t}.`, unsettle: (t) => `Jeg åbner igen: ${t}.`, stop: (t) => `Jeg stopper ${t}.`,
      snooze: (t, u) => `Jeg udsætter til ${u}: ${t}.`,
    },
    ask: "Skal jeg gøre det?", askKeep: "Skal jeg sende det nu eller gemme det til senere?",
    askReply: (n) => `Skal jeg sende dit svar til ${n} nu eller gemme det til senere?`,
    askStart: (p) => `Skal jeg starte den nye tråd i ${p} nu eller gemme den til senere?`,
    done: { sent: /(?<!\p{L})(?:sendt|afsendt)(?!\p{L})/u, started: /(?<!\p{L})(?:startet|sat i gang)(?!\p{L})/u, archived: /(?<!\p{L})arkiveret(?!\p{L})/u, settled: /(?<!\p{L})markeret som færdig(?!\p{L})/u, snoozed: /(?<!\p{L})(?:udsat|udskudt)(?!\p{L})/u, stopped: /(?<!\p{L})(?:stoppet|standset)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:ikke|intet|ingen|aldrig|vil|skal|kan|bliver|når|hvis|før|efter|klar|allerede|tidligere|endnu)(?!\p{L})/u,
  },
  fr: {
    name: "French", tone: "Address the user as vous.",
    yes: ["oui", "ouais", "ok", "okay", "d'accord", "bien sûr", "parfait", "exactement", "tout à fait", "absolument", "entendu", "ça marche", "très bien", "volontiers", "c'est ça", "c'est parfait"],
    go: ["vas y", "allez y", "fais le", "faites le", "faites", "fais ça", "faites ça", "continue", "continuez", "tu peux", "vous pouvez", "tu peux y aller", "vous pouvez y aller", "je confirme", "confirmé"],
    act: {
      send: ["envoie", "envoie le", "envoie la", "envoie ça", "envoie le message", "envoie la réponse", "envoyez", "envoyez le", "envoyez la", "envoyez ça", "envoyez le message", "envoyez la réponse", "tu peux l'envoyer", "vous pouvez l'envoyer", "tu peux envoyer", "vous pouvez envoyer"],
      start: ["démarre", "démarre le", "démarrez", "démarrez le", "lance", "lance le", "lancez", "lancez le", "commence", "commencez"],
      archive: ["archive", "archive le", "archivez", "archivez le", "archive ça", "archivez ça"],
      stop: ["arrête le", "arrêtez le"],
    },
    filler: ["s'il te plaît", "s'il vous plaît", "merci", "alors", "donc", "maintenant", "tout de suite", "euh", "bon", "ben", "eh bien", "et"],
    no: ["non", "non merci", "pas", "pas encore", "surtout pas", "annule", "annulez", "laisse tomber", "laissez tomber", "ne fais pas ça", "ne faites pas ça", "ne le fais pas", "ne le faites pas", "ne l'envoie pas", "ne l'envoyez pas", "n'envoie pas", "n'envoyez pas"],
    wait: ["attends", "attendez", "une minute", "un instant", "un moment", "une seconde", "ne raccroche pas", "ne raccrochez pas", "reste en ligne", "restez en ligne"],
    keep: ["garde le", "garde la", "gardez le", "gardez la", "garde le pour plus tard", "garde la pour plus tard", "gardez le pour plus tard", "gardez la pour plus tard", "plus tard", "pour plus tard", "pas maintenant"],
    hold: ["pause", "mets en pause", "mettez en pause", "mets en attente", "mettez en attente", "faites une pause"],
    hangUp: ["raccroche", "raccrochez", "tu peux raccrocher", "vous pouvez raccrocher", "termine l'appel", "terminez l'appel"],
    stop: ["stop", "arrête", "arrêtez", "chut", "tais toi", "taisez vous", "silence"],
    hello: ["bonjour", "bonsoir", "salut", "allô", "allo", "coucou", "tu es là", "vous êtes là", "tu m'entends", "vous m'entendez"],
    bye: ["au revoir", "à bientôt", "à plus", "bonne journée", "bonne soirée", "bonne nuit", "adieu"],
    byeAfter: ["salut", "ciao"],
    byeWhen: ["à plus tard", "à tout à l'heure", "à demain"],
    say: ["dis", "dit", "dire", "dites", "disait", "écris", "écrivez", "un", "sans"],
    not: ["ne", "n", "pas", "jamais", "rien", "aucun", "aucune", "sans", "non"],
    verb: { send: /envo/, start: /démarr|lanc|commenc/, archive: /archiv/, settle: /termin/, unsettle: /rouvr/, snooze: /report/, stop: /arrêt/ },
    thread: (n, p) => comma(n, p, "dans"),
    readback: {
      send: (to, m) => `J'envoie ce message à ${to} : « ${m} »`,
      sendOwn: (to, n) => `J'envoie votre réponse à ${to}. Elle fait ${n} ${n === 1 ? "mot" : "mots"}.`,
      start: (w, m) => `Je démarre un nouveau fil dans ${w} avec ce message : « ${m} »`,
      startOwn: (w, n) => `Je démarre un nouveau fil dans ${w} avec votre texte. Il fait ${n} ${n === 1 ? "mot" : "mots"}.`,
      archive: (t) => `J'archive ${t}.`, settle: (t) => `Je marque comme terminé : ${t}.`, unsettle: (t) => `Je rouvre ${t}.`, stop: (t) => `J'arrête ${t}.`,
      snooze: (t, u) => `Je reporte au ${u} : ${t}.`,
    },
    ask: "Voulez-vous que je le fasse ?", askKeep: "Je l'envoie maintenant ou je le garde pour plus tard ?",
    askReply: (n) => `J'envoie votre réponse à ${n} maintenant ou je la garde pour plus tard ?`,
    askStart: (p) => `Je démarre le nouveau fil dans ${p} maintenant ou je le garde pour plus tard ?`,
    done: { sent: /(?<!\p{L})envoyée?s?(?!\p{L})/u, started: /(?<!\p{L})(?:démarrée?|lancée?|commencée?)(?!\p{L})/u, archived: /(?<!\p{L})archivée?s?(?!\p{L})/u, settled: /(?<!\p{L})marquée?s? comme terminée?s?(?!\p{L})/u, snoozed: /(?<!\p{L})reportée?s?(?!\p{L})/u, stopped: /(?<!\p{L})arrêtée?s?(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:ne|n|pas|rien|aucune?|jamais|sera|seront|vais|va|peux|peut|quand|dès|si|avant|après|prête?|déjà|encore|tout à l'heure)(?!\p{L})/u,
  },
  es: {
    name: "Spanish", tone: "Address the user as tú, and use words understood in both Spain and Latin America.",
    yes: ["sí", "si", "claro", "claro que sí", "vale", "ok", "okay", "de acuerdo", "por supuesto", "perfecto", "correcto", "exacto", "desde luego", "dale", "eso es", "está bien", "muy bien"],
    go: ["adelante", "hazlo", "hágalo", "procede", "confirma", "confirmo", "confirmado", "sigue", "continúa", "puedes hacerlo"],
    act: {
      send: ["envíalo", "envíala", "envía", "envíelo", "envíela", "mándalo", "mándala", "manda", "mándaselo", "envíaselo", "puedes enviarlo", "puedes enviarla", "puedes mandarlo", "puedes mandarla", "envía el mensaje", "manda el mensaje", "envía la respuesta", "manda la respuesta"],
      start: ["inícialo", "inicia", "empieza", "empiézalo", "comienza", "arráncalo", "arranca", "lánzalo", "lanza", "inicia el hilo"],
      archive: ["archívalo", "archívala", "archiva", "archiva el hilo", "puedes archivarlo"],
      stop: ["páralo", "detenlo", "detén el hilo"],
    },
    filler: ["por favor", "gracias", "pues", "bueno", "ya", "ahora", "ahora mismo", "eh", "entonces", "y"],
    no: ["no", "no gracias", "no lo hagas", "no lo envíes", "no la envíes", "no lo mandes", "no la mandes", "cancela", "cancélalo", "todavía no", "aún no", "mejor no", "olvídalo", "déjalo", "nada", "para nada"],
    wait: ["espera", "espere", "un momento", "un segundo", "no cuelgues", "no cuelgue"],
    keep: ["guárdalo", "guárdala", "guárdalo para luego", "guárdala para luego", "guárdalo para más tarde", "guárdala para más tarde", "más tarde", "luego", "después", "ahora no", "para luego", "para más tarde"],
    hold: ["pausa", "ponlo en pausa", "ponte en pausa", "pon la llamada en pausa", "pon la llamada en espera", "en espera"],
    hangUp: ["cuelga", "puedes colgar", "termina la llamada", "finaliza la llamada", "corta la llamada"],
    stop: ["para", "alto", "basta", "cállate", "calla", "silencio", "stop"],
    hello: ["hola", "buenas", "buenos días", "buenas tardes", "estás ahí", "me oyes", "me escuchas"],
    bye: ["adiós", "chao", "chau", "hasta luego", "hasta pronto", "hasta la vista", "hasta la próxima", "nos vemos", "que tengas buen día"],
    byeAfter: ["ciao"],
    byeWhen: ["hasta mañana"],
    say: ["di", "dile", "dice", "dijo", "decir", "dicho", "escribe", "un", "sin"],
    not: ["no", "nunca", "jamás", "nada", "ningún", "ninguno", "ninguna", "sin"],
    verb: { send: /env[ií]|mand/, start: /inici|empie|empez|comien|arran|lanz/, archive: /arch[ií]v/, settle: /terminad|completad/, unsettle: /reabr/, snooze: /pospon|aplaz/, stop: /det[eé]n|deten|parar/ },
    thread: (n, p) => comma(n, p, "en"),
    readback: {
      send: (to, m) => `Envío este mensaje a ${to}: «${m}»`,
      sendOwn: (to, n) => `Envío tu respuesta a ${to}. Tiene ${n} ${n === 1 ? "palabra" : "palabras"}.`,
      start: (w, m) => `Inicio un hilo nuevo en ${w} con este mensaje: «${m}»`,
      startOwn: (w, n) => `Inicio un hilo nuevo en ${w} con tu texto. Tiene ${n} ${n === 1 ? "palabra" : "palabras"}.`,
      archive: (t) => `Archivo ${t}.`, settle: (t) => `Marco como terminado: ${t}.`, unsettle: (t) => `Reabro ${t}.`, stop: (t) => `Detengo ${t}.`,
      snooze: (t, u) => `Pospongo hasta el ${u}: ${t}.`,
    },
    ask: "¿Lo hago?", askKeep: "¿Lo envío ahora o lo guardo para más tarde?",
    askReply: (n) => `¿Envío ahora tu respuesta a ${n} o la guardo para más tarde?`,
    askStart: (p) => `¿Inicio ahora el hilo nuevo en ${p} o lo guardo para más tarde?`,
    done: { sent: /(?<!\p{L})(?:enviad[oa]s?|mandad[oa]s?|envié|mandé)(?!\p{L})/u, started: /(?<!\p{L})(?:iniciad[oa]|empezad[oa]|inicié)(?!\p{L})/u, archived: /(?<!\p{L})(?:archivad[oa]s?|archivé)(?!\p{L})/u, settled: /(?<!\p{L})(?:marcad[oa]s?|marqué) como terminad[oa]s?(?!\p{L})/u, snoozed: /(?<!\p{L})(?:pospuest[oa]s?|pospuse)(?!\p{L})/u, stopped: /(?<!\p{L})(?:detenid[oa]s?|detuve)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:no|nada|nunca|ningún|será|serán|va|voy|puedo|puede|cuando|si|antes|después|list[oa]|ya|todavía|aún)(?!\p{L})/u,
  },
  "pt-BR": {
    name: "Brazilian Portuguese", tone: "Address the user as você.",
    yes: ["sim", "claro", "ok", "okay", "certo", "isso", "isso mesmo", "com certeza", "beleza", "perfeito", "exato", "exatamente", "tá", "tá bom", "está bem", "está bom", "tudo bem", "pode ser", "combinado"],
    go: ["pode", "pode ir", "vai", "vai em frente", "vá em frente", "pode fazer", "faz isso", "faça isso", "confirmo", "confirma", "confirmado", "prossiga", "pode seguir", "siga em frente"],
    act: {
      send: ["envia", "envie", "enviar", "pode enviar", "pode mandar", "manda", "mande", "envia isso", "manda isso", "envie a mensagem", "manda a mensagem", "pode enviar a mensagem", "pode mandar a mensagem", "pode enviar a resposta", "envie a resposta"],
      start: ["começa", "comece", "pode começar", "inicia", "inicie", "iniciar", "pode iniciar"],
      archive: ["arquiva", "arquive", "arquivar", "pode arquivar"],
      stop: ["pode parar", "para ela", "pare a thread"],
    },
    filler: ["por favor", "obrigado", "obrigada", "então", "agora", "já", "é", "né", "ah", "aí", "e"],
    no: ["não", "não obrigado", "não obrigada", "não faça isso", "não faz isso", "não envie", "não envia", "não manda", "não mande", "cancela", "cancele", "deixa pra lá", "deixa para lá", "ainda não", "melhor não", "esquece", "esqueça"],
    wait: ["espera", "espere", "espera aí", "peraí", "calma", "um momento", "um minuto", "não desligue", "não desliga"],
    keep: ["guarda", "guarde", "guarda pra depois", "guarda para depois", "guarde para depois", "deixa pra depois", "deixa para depois", "depois", "mais tarde", "para depois", "pra depois", "agora não", "salva", "salva pra depois"],
    hold: ["pausa", "pausar", "coloca em espera", "coloque em espera", "em espera"],
    hangUp: ["desliga", "desligue", "pode desligar", "encerra a ligação", "encerre a ligação", "encerra a chamada", "encerre a chamada"],
    stop: ["para", "pare", "chega", "silêncio", "quieto", "stop"],
    hello: ["oi", "olá", "alô", "bom dia", "boa tarde", "está aí", "tá aí", "está me ouvindo", "tá me ouvindo"],
    bye: ["tchau", "tchau tchau", "até logo", "até mais", "até breve", "adeus", "tenha um bom dia"],
    byeAfter: ["falou", "ciao"],
    byeWhen: ["até mais tarde", "até amanhã"],
    say: ["diga", "diz", "disse", "dizer", "fala", "fale", "falou", "escreva", "um", "sem"],
    not: ["não", "nunca", "jamais", "nada", "nenhum", "nenhuma", "sem"],
    verb: { send: /envi|mand/, start: /inici|começ|comec/, archive: /arquiv/, settle: /concluíd|conclu/, unsettle: /reabr/, snooze: /adi(?:ar|o)/, stop: /parar|paro\b/ },
    thread: (n, p) => comma(n, p, "em"),
    readback: {
      send: (to, m) => `Vou enviar esta mensagem para ${to}: “${m}”`,
      sendOwn: (to, n) => `Vou enviar sua resposta para ${to}. Ela tem ${n} ${n === 1 ? "palavra" : "palavras"}.`,
      start: (w, m) => `Vou iniciar uma nova thread em ${w} com esta mensagem: “${m}”`,
      startOwn: (w, n) => `Vou iniciar uma nova thread em ${w} com o seu texto. Ele tem ${n} ${n === 1 ? "palavra" : "palavras"}.`,
      archive: (t) => `Vou arquivar ${t}.`, settle: (t) => `Vou marcar como concluída: ${t}.`, unsettle: (t) => `Vou reabrir ${t}.`, stop: (t) => `Vou parar ${t}.`,
      snooze: (t, u) => `Vou adiar até ${u}: ${t}.`,
    },
    ask: "Posso fazer isso?", askKeep: "Envio agora ou guardo para depois?",
    askReply: (n) => `Envio sua resposta para ${n} agora ou guardo para depois?`,
    askStart: (p) => `Inicio a nova thread em ${p} agora ou guardo para depois?`,
    done: { sent: /(?<!\p{L})(?:enviad[oa]s?|mandad[oa]s?|enviei|mandei)(?!\p{L})/u, started: /(?<!\p{L})(?:iniciad[oa]|iniciei|comecei)(?!\p{L})/u, archived: /(?<!\p{L})(?:arquivad[oa]s?|arquivei)(?!\p{L})/u, settled: /(?<!\p{L})(?:marcad[oa]s?|marquei) como concluíd[oa]s?(?!\p{L})/u, snoozed: /(?<!\p{L})(?:adiad[oa]s?|adiei)(?!\p{L})/u, stopped: /(?<!\p{L})(?:parad[oa]s?|parei)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:não|nada|nunca|nenhuma?|será|serão|vai|vou|posso|pode|quando|se|antes|depois|pront[oa]|já|ainda)(?!\p{L})/u,
  },
  it: {
    name: "Italian", tone: "Address the user as tu.",
    yes: ["sì", "si", "certo", "certamente", "ok", "okay", "va bene", "d'accordo", "perfetto", "esatto", "esattamente", "giusto", "assolutamente sì", "volentieri", "benissimo"],
    go: ["procedi", "vai", "vai pure", "fallo", "fai pure", "fai così", "confermo", "confermato", "continua", "puoi procedere"],
    act: {
      send: ["invialo", "inviala", "invia", "mandalo", "mandala", "manda", "spediscilo", "puoi inviarlo", "puoi inviarla", "puoi mandarlo", "invia pure", "manda pure", "invia il messaggio", "manda il messaggio", "invia la risposta", "manda la risposta"],
      start: ["avvialo", "avvia", "avvia pure", "inizia", "comincia", "fallo partire", "avvia il thread"],
      archive: ["archivialo", "archivia", "archivia pure", "archivia il thread"],
      stop: ["fermalo", "ferma il thread"],
    },
    filler: ["per favore", "per piacere", "grazie", "adesso", "ora", "subito", "allora", "dai", "eh", "e"],
    no: ["no", "no grazie", "non farlo", "non inviarlo", "non inviarla", "non mandarlo", "non mandarla", "annulla", "lascia stare", "lascia perdere", "non ancora", "meglio di no", "niente"],
    wait: ["aspetta", "un attimo", "un momento", "aspetta un attimo", "non riattaccare", "resta in linea"],
    keep: ["tienilo", "tienila", "tienilo per dopo", "tienila per dopo", "conservalo", "conservalo per dopo", "salvalo", "salvalo per dopo", "dopo", "più tardi", "per dopo", "non adesso", "non ora"],
    hold: ["pausa", "metti in pausa", "metti in attesa", "mettimi in attesa"],
    hangUp: ["riattacca", "puoi riattaccare", "chiudi la chiamata", "termina la chiamata", "metti giù"],
    stop: ["basta", "stop", "zitto", "silenzio", "smettila", "fermati", "fermo"],
    hello: ["ciao", "salve", "ehi", "buongiorno", "buonasera", "pronto", "ci sei", "mi senti"],
    bye: ["arrivederci", "ciao ciao", "a presto", "alla prossima", "buona giornata", "buona serata", "addio"],
    byeAfter: ["ciao"],
    byeWhen: ["a dopo", "a domani"],
    say: ["di'", "di", "dice", "detto", "dire", "scrivi", "un", "senza"],
    not: ["non", "no", "mai", "niente", "nulla", "nessun", "nessuno", "nessuna", "senza"],
    verb: { send: /invi|mand/, start: /avvi|inizi|cominci/, archive: /archivi/, settle: /completat/, unsettle: /riapr/, snooze: /posticip|rimand/, stop: /ferm/ },
    thread: (n, p) => comma(n, p, "in"),
    readback: {
      send: (to, m) => `Invio questo messaggio a ${to}: «${m}»`,
      sendOwn: (to, n) => `Invio la tua risposta a ${to}. È di ${n} ${n === 1 ? "parola" : "parole"}.`,
      start: (w, m) => `Avvio un nuovo thread in ${w} con questo messaggio: «${m}»`,
      startOwn: (w, n) => `Avvio un nuovo thread in ${w} con il tuo testo. È di ${n} ${n === 1 ? "parola" : "parole"}.`,
      archive: (t) => `Archivio ${t}.`, settle: (t) => `Segno come completato: ${t}.`, unsettle: (t) => `Riapro ${t}.`, stop: (t) => `Fermo ${t}.`,
      snooze: (t, u) => `Posticipo a ${u}: ${t}.`,
    },
    ask: "Procedo?", askKeep: "Lo invio ora o lo tengo per dopo?",
    askReply: (n) => `Invio ora la tua risposta a ${n} o la tengo per dopo?`,
    askStart: (p) => `Avvio ora il nuovo thread in ${p} o lo tengo per dopo?`,
    done: { sent: /(?<!\p{L})(?:inviat[oaie]|mandat[oaie]|spedit[oaie])(?!\p{L})/u, started: /(?<!\p{L})(?:avviat[oa]|iniziat[oa])(?!\p{L})/u, archived: /(?<!\p{L})archiviat[oaie](?!\p{L})/u, settled: /(?<!\p{L})segnat[oaie] come completat[oaie](?!\p{L})/u, snoozed: /(?<!\p{L})posticipat[oaie](?!\p{L})/u, stopped: /(?<!\p{L})fermat[oaie](?!\p{L})/u },
    notDone: /(?<!\p{L})(?:non|niente|nulla|nessun\p{L}?|mai|sarà|saranno|posso|può|quando|se|appena|prima|dopo|pront[oa]|già|ancora)(?!\p{L})/u,
  },
  ja: {
    name: "Japanese", tone: "Speak in polite です/ます.", tight: true,
    yes: ["はい", "ええ", "もちろん", "もちろんです", "オーケー", "オッケー", "オーケーです", "ok", "okです", "お願いします", "それでお願いします", "それで大丈夫です", "それでいいです", "問題ありません", "問題ないです", "そうしてください", "その通りです", "了解です"],
    go: ["進めてください", "進めて", "やってください", "やって", "実行してください", "実行して", "続けてください", "どうぞ"],
    act: {
      send: ["送ってください", "送って", "送信してください", "送信して", "送信", "それを送ってください", "それを送って", "メッセージを送ってください", "返信を送ってください"],
      start: ["始めてください", "始めて", "開始してください", "開始して", "スタートしてください", "スタートして", "立ち上げてください"],
      archive: ["アーカイブしてください", "アーカイブして"],
      stop: ["止めてください", "止めて", "停止してください", "停止して"],
    },
    filler: ["あ", "えっと", "えーと", "うん", "じゃあ", "では", "それでは", "今すぐ", "すぐ", "今", "ありがとう", "ありがとうございます", "ね", "よ"],
    no: ["いいえ", "いや", "いえ", "違います", "違う", "だめ", "だめです", "ダメ", "ダメです", "やめてください", "やめて", "やめておきます", "やめときます", "しないでください", "しないで", "送らないでください", "送らないで", "まだです", "まだ", "キャンセル", "キャンセルして", "キャンセルしてください", "結構です", "いいです", "大丈夫です"],
    wait: ["待って", "待ってください", "ちょっと待って", "ちょっと待ってください", "切らないで", "切らないでください"],
    keep: ["後で", "あとで", "後にして", "後にしてください", "後で送ります", "保存して", "保存してください", "保存しておいて", "保存しておいてください", "取っておいて", "取っておいてください", "今はいいです"],
    hold: ["保留", "保留にして", "保留にしてください", "一時停止", "一時停止して", "一時停止してください"],
    hangUp: ["電話を切って", "電話を切ってください", "切って", "切ってください", "通話を終了して", "通話を終了してください", "通話終了"],
    stop: ["ストップ", "止まって", "黙って", "静かにして", "静かにしてください"],
    hello: ["もしもし", "こんにちは", "おはよう", "おはようございます", "こんばんは", "聞こえますか", "いますか"],
    bye: ["さようなら", "さよなら", "バイバイ", "じゃあね", "またね", "じゃあまた", "ではまた", "また今度", "失礼します", "おやすみ", "おやすみなさい"],
    byeAfter: [],
    byeWhen: [],
    say: [],
    not: ["ない", "ません", "ず", "なし"],
    verb: { send: /送/, start: /始め|開始|スタート/, archive: /アーカイブ/, settle: /完了/, unsettle: /再び開|再開/, snooze: /スヌーズ/, stop: /停止|止め/ },
    thread: (n, p) => (p ? `${p}の「${n}」` : `「${n}」`),
    readback: {
      send: (to, m) => `${to}に次のメッセージを送ります：「${m}」`,
      sendOwn: (to) => `${to}にあなたの返信を送ります。`,
      start: (w, m) => `${w}で新しいスレッドを始めます。メッセージは：「${m}」`,
      startOwn: (w) => `${w}で、あなたの文章を使って新しいスレッドを始めます。`,
      archive: (t) => `${t}をアーカイブします。`, settle: (t) => `${t}を完了にします。`, unsettle: (t) => `${t}を再び開きます。`, stop: (t) => `${t}を停止します。`,
      snooze: (t, u) => `${t}を${u}までスヌーズします。`,
    },
    ask: "進めてよろしいですか？", askKeep: "今送りますか、それとも後のために保存しますか？",
    askReply: (n) => `「${n}」への返信を今送りますか、それとも後のために保存しますか？`,
    askStart: (p) => `${p}で新しいスレッドを今始めますか、それとも後のために保存しますか？`,
    done: { sent: /送りました|送信しました|送信済み/, started: /始めました|開始しました/, archived: /アーカイブしました/, settled: /完了にしました/, snoozed: /スヌーズしました/, stopped: /停止しました|止めました/ },
    notDone: /まだ|たら|すでに|先ほど|さっき/,
  },
  ko: {
    name: "Korean", tone: "Speak in polite 해요체.", tight: true,
    yes: ["네", "예", "넵", "응", "그래", "그래요", "좋아", "좋아요", "좋습니다", "맞아요", "맞습니다", "물론", "물론이죠", "물론이에요", "오케이", "ok", "그럼요"],
    go: ["진행해 주세요", "진행해", "진행하세요", "그렇게 해 주세요", "그렇게 해", "그렇게 하세요", "해 주세요", "해 줘", "하세요"],
    act: {
      send: ["보내 주세요", "보내 줘", "보내세요", "보내", "전송해 주세요", "전송해 줘", "그거 보내 주세요", "그렇게 보내 주세요", "메시지 보내 주세요", "답장 보내 주세요"],
      start: ["시작해 주세요", "시작해 줘", "시작하세요", "시작해"],
      archive: ["보관해 주세요", "보관해 줘", "보관하세요", "보관해"],
      stop: ["중지해 주세요", "중지해 줘", "멈춰 주세요", "멈춰 줘", "중단해 주세요"],
    },
    filler: ["음", "어", "그럼", "지금", "바로", "고마워요", "감사합니다", "그냥"],
    no: ["아니요", "아니오", "아뇨", "아니", "하지 마세요", "하지 마", "하지 말아 주세요", "보내지 마세요", "보내지 마", "취소", "취소해 주세요", "취소해 줘", "됐어요", "됐습니다", "괜찮아요", "괜찮습니다", "아직이요", "아직 아니에요"],
    wait: ["잠깐", "잠깐만", "잠깐만요", "잠시만요", "기다려", "기다려 주세요", "끊지 마세요", "끊지 마"],
    keep: ["나중에", "나중에 보내 주세요", "나중에 보낼게요", "나중에 할게요", "저장해 주세요", "저장해 줘", "나중을 위해 저장해 주세요", "지금은 말고요"],
    hold: ["보류", "보류해 주세요", "일시 정지", "일시 정지해 주세요", "대기해 주세요"],
    hangUp: ["끊어 주세요", "끊어 줘", "전화 끊어 주세요", "전화를 끊어 주세요", "통화 종료", "통화를 종료해 주세요", "통화 종료해 주세요"],
    stop: ["그만", "그만해", "그만하세요", "멈춰", "스톱", "조용히 해 주세요"],
    hello: ["안녕하세요", "안녕", "여보세요", "들리세요", "들려요", "거기 있어요", "거기 계세요"],
    bye: ["안녕히 계세요", "안녕히 가세요", "잘 있어요", "잘 있어", "끊을게요", "이만 끊을게요", "이제 끊을게요", "끊겠습니다", "바이바이", "다음에 봐요", "또 봐요", "나중에 봐요", "수고하세요", "좋은 하루 보내세요"],
    byeAfter: ["안녕"],
    byeWhen: [],
    say: [],
    not: ["지마", "지말", "않", "안", "못", "없"],
    verb: { send: /보내|보낼|전송/, start: /시작/, archive: /보관/, settle: /완료/, unsettle: /다시열/, snooze: /미루|미룰/, stop: /중지|멈추|멈출|중단/ },
    thread: (n, p) => (p ? `${p}의 “${n}”` : `“${n}”`),
    readback: {
      send: (to, m) => `${to}에 이 메시지를 보낼게요: “${m}”`,
      sendOwn: (to) => `${to}에 답장을 보낼게요.`,
      start: (w, m) => `${w}에서 새 스레드를 시작할게요. 메시지는: “${m}”`,
      startOwn: (w) => `${w}에서 말씀하신 내용으로 새 스레드를 시작할게요.`,
      archive: (t) => `${t}, 보관할게요.`, settle: (t) => `${t}, 완료로 표시할게요.`, unsettle: (t) => `${t}, 다시 열게요.`, stop: (t) => `${t}, 중지할게요.`,
      snooze: (t, u) => `${t}, ${u}까지 미룰게요.`,
    },
    ask: "진행할까요?", askKeep: "지금 보낼까요, 아니면 나중을 위해 저장할까요?",
    askReply: (n) => `“${n}”에 보낼 답장을 지금 보낼까요, 아니면 나중을 위해 저장할까요?`,
    askStart: (p) => `${p}에서 새 스레드를 지금 시작할까요, 아니면 나중을 위해 저장할까요?`,
    done: { sent: /보냈|전송했/, started: /시작했/, archived: /보관했/, settled: /완료로 ?표시했/, snoozed: /미뤘/, stopped: /중지했|멈췄/ },
    notDone: /않|아직|면|이미|아까/,
  },
  sl: {
    name: "Slovenian", tone: "Address the user as vi (vikanje).",
    yes: ["ja", "seveda", "v redu", "ok", "okej", "okay", "prav", "točno", "tako je", "drži", "vsekakor", "odlično", "super", "lahko", "z veseljem"],
    go: ["kar", "kar daj", "kar dajte", "daj", "dajte", "naredi to", "naredi", "naredite to", "naredite", "kar naredi", "kar naredite", "stori to", "storite to", "nadaljuj", "nadaljujte", "izvedi", "izvedite", "potrjujem", "potrdi", "naj bo"],
    act: {
      // Speech-to-text drops the soft j ("Ja, pošli", 24 December).
      send: ["pošlji", "pošli", "pošljite", "pošlite", "pošlji ga", "pošlji to", "pošljite ga", "pošljite to", "kar pošlji", "kar pošljite", "pošlji sporočilo", "pošljite sporočilo", "pošlji odgovor", "pošljite odgovor", "lahko pošlješ", "lahko pošljete"],
      start: ["začni", "začnite", "zaženi", "zaženite", "zaženi jo", "zaženite jo", "kar začni", "kar začnite"],
      archive: ["arhiviraj", "arhivirajte", "arhiviraj jo", "arhivirajte jo", "arhiviraj to", "kar arhiviraj", "kar arhivirajte"],
      stop: ["ustavi jo", "ustavite jo"],
    },
    filler: ["prosim", "hvala", "zdaj", "takoj", "torej", "in"],
    no: ["ne", "ne hvala", "nikar", "nikakor", "ne naredi tega", "tega ne naredi", "ne naredite tega", "tega ne naredite", "ne pošlji", "ne pošiljaj", "ne pošljite", "ne pošiljajte", "prekliči", "prekličite", "pozabi", "pozabite", "pusti", "pustite", "še ne", "raje ne"],
    wait: ["počakaj", "počakajte", "trenutek", "samo trenutek", "ne odloži", "ne odložite"],
    keep: ["shrani", "shranite", "shrani za pozneje", "shranite za pozneje", "za pozneje", "pozneje", "kasneje", "ne zdaj"],
    hold: ["pavza", "premor", "na čakanje", "daj na čakanje", "dajte na čakanje"],
    hangUp: ["odloži", "odložite", "prekini", "prekinite", "prekini klic", "prekinite klic", "končaj klic", "končajte klic", "lahko odložiš", "lahko odložite"],
    stop: ["stop", "stoj", "nehaj", "nehajte", "tiho", "tišina", "dovolj"],
    hello: ["živjo", "zdravo", "halo", "dober dan", "dobro jutro", "dober večer", "si tam", "ste tam", "me slišiš", "me slišite"],
    bye: ["nasvidenje", "na svidenje", "adijo", "lep dan", "se slišimo", "se vidimo", "lahko noč", "srečno"],
    byeAfter: ["čao", "živjo", "zdravo"],
    byeWhen: [],
    say: ["reci", "recite", "rekel", "rekla", "reklo", "povej", "povejte", "brez"],
    not: ["ne", "ni", "niso", "nikoli", "nič", "noben", "nobena", "nobenega", "brez", "nikar"],
    verb: { send: /pošlj|pošilj/, start: /začen|začn|začet|zaže|zagn/, archive: /arhiv/, settle: /končan/, unsettle: /odpr|odpir/, snooze: /odlag|odlož/, stop: /ustav/ },
    thread: (n, p) => comma(n, p, "v"),
    readback: {
      send: (to, m) => `To sporočilo pošiljam v nit ${to}: „${m}“`,
      sendOwn: (to, n) => `Vaš odgovor pošiljam v nit ${to}. Število besed: ${n}.`,
      start: (w, m) => `Začenjam novo nit v ${w} s tem sporočilom: „${m}“`,
      startOwn: (w, n) => `Začenjam novo nit v ${w} z vašim besedilom. Število besed: ${n}.`,
      archive: (t) => `Arhiviram ${t}.`, settle: (t) => `Kot končano označujem: ${t}.`, unsettle: (t) => `Znova odpiram ${t}.`, stop: (t) => `Ustavljam ${t}.`,
      snooze: (t, u) => `Do ${u} odlagam: ${t}.`,
    },
    ask: "Naj to storim?", askKeep: "Naj pošljem zdaj ali shranim za pozneje?",
    askReply: (n) => `Naj vaš odgovor v nit ${n} pošljem zdaj ali shranim za pozneje?`,
    askStart: (p) => `Naj novo nit v ${p} začnem zdaj ali shranim za pozneje?`,
    done: { sent: /(?<!\p{L})(?:poslal[aio]?|poslan[aoi]?)(?!\p{L})/u, started: /(?<!\p{L})(?:začel[aio]?|zagnal[aio]?|zagnan[aoi]?)(?!\p{L})/u, archived: /(?<!\p{L})(?:arhiviral[aio]?|arhiviran[aoi]?)(?!\p{L})/u, settled: /(?<!\p{L})(?:označil[aio]?|označen[aoi]?)(?!\p{L})/u, snoozed: /(?<!\p{L})(?:odložil[aio]?|odložen[aoi]?)(?!\p{L})/u, stopped: /(?<!\p{L})(?:ustavil[aio]?|ustavljen[aoi]?)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:ne|ni|nisem|niso|nič|bo|bom|bodo|lahko|ko|če|preden|potem|že|še|pripravljen\p{L}?)(?!\p{L})/u,
  },
  nl: {
    name: "Dutch", tone: "Address the user as je.",
    yes: ["ja", "jep", "jawel", "ja hoor", "prima", "goed", "is goed", "dat is goed", "oké", "ok", "okay", "oke", "zeker", "zeker weten", "natuurlijk", "tuurlijk", "klopt", "dat klopt", "graag", "ja graag", "akkoord", "perfect", "top", "precies"],
    go: ["doe maar", "doe het", "doe het maar", "doe dat", "doe dat maar", "ga je gang", "ga door", "ga maar door", "ga verder", "voer maar uit", "ik bevestig het", "bevestigd"],
    act: {
      send: ["verstuur", "verstuur het", "verstuur hem", "verstuur maar", "verstuur het maar", "verstuur hem maar", "versturen", "verstuur dat", "verstuur dat maar", "stuur dat", "stuur dat maar", "stuur het", "stuur hem", "stuur maar", "stuur het maar", "stuur hem maar", "verzend", "verzend het", "verzenden", "verstuur het bericht", "stuur het bericht", "verstuur het antwoord", "stuur het antwoord", "je mag het versturen", "je kunt het versturen"],
      start: ["start", "start het", "start hem", "start maar", "start de thread", "starten", "begin", "begin maar"],
      archive: ["archiveer", "archiveer het", "archiveer hem", "archiveer maar", "archiveer de thread", "archiveren"],
      stop: ["stop hem", "stop de thread"],
    },
    // "maar" alone is "but" ("Ja, maar"): only inside whole phrases.
    filler: ["alsjeblieft", "alstublieft", "dank je", "dank je wel", "dankjewel", "dank u", "bedankt", "nu", "meteen", "even", "gewoon", "eh", "uh", "dan", "dus", "nou", "en"],
    no: ["nee", "nee hoor", "nee dank je", "nee bedankt", "niet", "niet doen", "doe maar niet", "doe het niet", "doe dat niet", "nog niet", "liever niet", "toch niet", "zeker niet", "absoluut niet", "hoeft niet", "laat maar", "laat maar zitten", "annuleer", "annuleren", "vergeet het", "vergeet het maar", "stuur het niet", "stuur hem niet", "verstuur het niet", "verstuur hem niet", "niet versturen", "niet verzenden"],
    wait: ["wacht", "wacht even", "even wachten", "een moment", "momentje", "een momentje", "niet ophangen", "hang niet op", "blijf aan de lijn"],
    keep: ["bewaar het", "bewaar hem", "bewaren", "bewaar het voor later", "bewaar hem voor later", "bewaren voor later", "voor later", "later", "straks", "nu niet", "niet nu"],
    hold: ["pauze", "even pauze", "pauzeer", "pauzeer het gesprek", "in de wacht", "zet in de wacht", "zet het gesprek in de wacht", "zet me in de wacht"],
    hangUp: ["hang op", "hang maar op", "ophangen", "je mag ophangen", "je kunt ophangen", "beëindig het gesprek", "verbreek de verbinding"],
    stop: ["stop", "hou op", "houd op", "stil", "wees stil", "hou je mond", "genoeg"],
    hello: ["hallo", "hoi", "hey", "hé", "goedemorgen", "goedemiddag", "goedenavond", "ben je daar", "ben je er nog", "hoor je me", "kun je me horen"],
    bye: ["doei", "doeg", "tot ziens", "tot de volgende keer", "tot gauw", "fijne dag", "fijne dag nog", "fijne avond", "de mazzel"],
    byeAfter: ["dag", "hoi", "ciao"],
    byeWhen: ["tot morgen", "tot later", "tot straks"],
    say: ["zeg", "zegt", "zei", "zeggen", "gezegd", "schrijf", "schrijven", "een", "geen", "zonder"],
    not: ["niet", "geen", "nooit", "niets", "niks", "zonder", "niemand"],
    verb: { send: /stuur|sturen|verzend/, start: /start|begin/, archive: /archiv/, settle: /afgerond|afrond/, unsettle: /heropen/, snooze: /\bstel\b|uitstel|uitgesteld/, stop: /\bstop/ },
    thread: (n, p) => comma(n, p, "in"),
    readback: {
      send: (to, m) => `Ik verstuur dit bericht naar ${to}: “${m}”`,
      sendOwn: (to, n) => `Ik verstuur je antwoord naar ${to}. Het telt ${n} ${n === 1 ? "woord" : "woorden"}.`,
      start: (w, m) => `Ik start een nieuwe thread in ${w} met dit bericht: “${m}”`,
      startOwn: (w, n) => `Ik start een nieuwe thread in ${w} met jouw tekst. Die telt ${n} ${n === 1 ? "woord" : "woorden"}.`,
      archive: (t) => `Ik archiveer ${t}.`, settle: (t) => `Ik markeer als afgerond: ${t}.`, unsettle: (t) => `Ik heropen ${t}.`, stop: (t) => `Ik stop ${t}.`,
      snooze: (t, u) => `Ik stel uit tot ${u}: ${t}.`,
    },
    ask: "Zal ik dat doen?", askKeep: "Nu versturen of bewaren voor later?",
    askReply: (n) => `Zal ik je antwoord naar ${n} nu versturen of bewaren voor later?`,
    askStart: (p) => `Zal ik de nieuwe thread in ${p} nu starten of bewaren voor later?`,
    done: { sent: /(?<!\p{L})(?:verstuurd|gestuurd|verzonden)(?!\p{L})/u, started: /(?<!\p{L})(?:gestart|begonnen)(?!\p{L})/u, archived: /(?<!\p{L})gearchiveerd(?!\p{L})/u, settled: /(?<!\p{L})(?:gemarkeerd als afgerond|als afgerond gemarkeerd)(?!\p{L})/u, snoozed: /(?<!\p{L})uitgesteld(?!\p{L})/u, stopped: /(?<!\p{L})gestopt(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:niet|niets|niks|geen|nooit|nog|wordt|worden|zal|zullen|kan|kunnen|wil|zou|als (?!afgerond)|wanneer|zodra|indien|voordat|nadat|klaar|al|eerder|net)(?!\p{L})/u,
  },
  sv: {
    name: "Swedish", tone: "Address the user as du.",
    // "Det är bra" is left out: it's also "no, that's enough".
    yes: ["ja", "japp", "jajamän", "jo", "jadå", "ja tack", "ja visst", "visst", "självklart", "absolut", "okej", "ok", "okay", "det låter bra", "låter bra", "precis", "stämmer", "det stämmer", "perfekt", "toppen", "gärna", "helt rätt"],
    go: ["gör det", "gör så", "kör", "kör på", "kör på det", "kör bara", "fortsätt", "det får du gärna", "det kan du göra", "jag bekräftar", "bekräfta", "bekräftat"],
    act: {
      send: ["skicka", "skicka det", "skicka den", "skicka iväg", "skicka iväg det", "skicka iväg den", "skicka meddelandet", "skicka svaret", "skicka bara", "skicka bara det", "sänd", "sänd det", "du kan skicka det", "du kan skicka den", "du får gärna skicka det"],
      start: ["starta", "starta den", "starta det", "starta tråden", "sätt igång", "sätt i gång", "sätt igång den", "börja"],
      archive: ["arkivera", "arkivera den", "arkivera det", "arkivera tråden"],
      stop: ["stoppa den", "stoppa tråden", "stanna den"],
    },
    filler: ["tack", "tack så mycket", "snälla", "nu", "då", "så", "eh", "öh", "bara", "genast", "alltså", "bra", "och"],
    no: ["nej", "nej tack", "nä", "näe", "gör det inte", "gör inte det", "låt bli", "låt det vara", "inte", "inte än", "inte ännu", "helst inte", "absolut inte", "verkligen inte", "avbryt", "glöm det", "strunta i det", "skicka inte", "skicka det inte", "skicka inte det", "skicka den inte", "skicka inte den"],
    wait: ["vänta", "vänta lite", "ett ögonblick", "en sekund", "lägg inte på", "häng kvar"],
    keep: ["spara", "spara det", "spara den", "spara det till senare", "spara den till senare", "till senare", "senare", "inte nu"],
    hold: ["paus", "pausa", "ta en paus", "pausa samtalet", "parkera samtalet", "sätt samtalet på vänt"],
    hangUp: ["lägg på", "du kan lägga på", "du får lägga på", "avsluta samtalet"],
    stop: ["stopp", "stop", "sluta", "tyst", "var tyst", "håll tyst"],
    hello: ["hej", "hejsan", "hallå", "tjena", "god morgon", "godmorgon", "god kväll", "är du där", "hör du mig", "kan du höra mig"],
    bye: ["hej då", "hejdå", "adjö", "vi ses", "vi ses i morgon", "vi ses imorgon", "vi ses senare", "vi hörs", "vi hörs senare", "ha det", "ha det bra", "ha det så bra", "ha en bra dag", "ha en trevlig dag", "god natt"],
    byeAfter: ["hej", "hej hej"],
    byeWhen: [],
    say: ["säg", "säga", "säger", "sa", "sade", "sagt", "skriv", "skriva", "ett", "inget", "utan"],
    not: ["inte", "ej", "icke", "ingen", "inget", "inga", "aldrig", "utan"],
    verb: { send: /skick|sänd/, start: /start|sätt\S* i ?gång|börja/, archive: /arkiv/, settle: /som klar|klarmark/, unsettle: /öppn/, snooze: /skjut/, stop: /stopp|stann/ },
    thread: (n, p) => comma(n, p, "i"),
    readback: {
      send: (to, m) => `Jag skickar det här meddelandet till ${to}: "${m}"`,
      sendOwn: (to, n) => `Jag skickar ditt svar till ${to}. Det är på ${n} ord.`,
      start: (w, m) => `Jag startar en ny tråd i ${w} med det här meddelandet: "${m}"`,
      startOwn: (w, n) => `Jag startar en ny tråd i ${w} med din text. Den är på ${n} ord.`,
      archive: (t) => `Jag arkiverar ${t}.`, settle: (t) => `Jag markerar som klar: ${t}.`, unsettle: (t) => `Jag öppnar igen: ${t}.`, stop: (t) => `Jag stoppar ${t}.`,
      snooze: (t, u) => `Jag skjuter upp till ${u}: ${t}.`,
    },
    ask: "Ska jag göra det?", askKeep: "Ska jag skicka det nu eller spara det till senare?",
    askReply: (n) => `Ska jag skicka ditt svar till ${n} nu eller spara det till senare?`,
    askStart: (p) => `Ska jag starta den nya tråden i ${p} nu eller spara den till senare?`,
    done: { sent: /(?<!\p{L})(?:skicka[dt]|skickats|skickades|skickade|sänt)(?!\p{L})/u, started: /(?<!\p{L})(?:starta[dt]|startats|startade)(?!\p{L})/u, archived: /(?<!\p{L})(?:arkivera[dt]|arkiverats|arkiverade)(?!\p{L})/u, settled: /(?<!\p{L})(?:markerat|markerad|markerats) som klar(?!\p{L})/u, snoozed: /(?<!\p{L})(?:skjutit upp|uppskjute[nt])(?!\p{L})/u, stopped: /(?<!\p{L})(?:stoppa[dt]|stoppats|stoppade)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:inte|inget|ingen|inga|aldrig|ska|skall|kommer|kan|blir|när|om|innan|efter|redan|tidigare|än|ännu|redo|vill)(?!\p{L})/u,
  },
  nb: {
    name: "Norwegian (Bokmål)", tone: "Address the user as du.",
    // "Det går bra" is left out: it's also "no, I'm fine".
    yes: ["ja", "jo", "jepp", "japp", "ja takk", "ok", "okay", "okei", "selvfølgelig", "klart", "klart det", "greit", "det er greit", "det er fint", "den er god", "absolutt", "gjerne", "veldig gjerne", "stemmer", "det stemmer", "høres bra ut", "det høres bra ut", "perfekt", "supert"],
    go: ["gjør det", "bare gjør det", "kjør", "kjør på", "bare kjør", "kjør i gang", "fortsett", "gå videre", "det må du gjerne", "det kan du gjøre", "jeg bekrefter", "bekreft", "bekreftet"],
    act: {
      send: ["send", "send den", "send det", "send meldingen", "send svaret", "bare send", "bare send den", "bare send det", "send den av gårde", "du kan sende den", "du kan gjerne sende den"],
      start: ["start", "start den", "start det", "start tråden", "sett i gang", "sett den i gang"],
      archive: ["arkiver", "arkiver den", "arkiver det", "arkiver tråden"],
      stop: ["stopp den", "stopp tråden", "stans den"],
    },
    filler: ["takk", "tusen takk", "bare", "nå", "da", "så", "eh", "øh", "vær så snill", "med en gang", "bra", "fint", "og"],
    no: ["nei", "nei takk", "niks", "la være", "la det være", "ikke gjør det", "gjør det ikke", "ikke", "ikke ennå", "ikke enda", "helst ikke", "absolutt ikke", "avbryt", "glem det", "dropp det", "ikke send", "ikke send den", "ikke send det", "send den ikke", "send det ikke"],
    wait: ["vent", "vent litt", "vent nå", "et øyeblikk", "ett øyeblikk", "ikke legg på", "bli på linja"],
    keep: ["lagre den", "lagre det", "lagre den til senere", "lagre det til senere", "spar den til senere", "spar det til senere", "ta vare på den", "til senere", "senere", "ikke nå"],
    hold: ["pause", "ta en pause", "sett på pause", "sett samtalen på pause", "sett samtalen på vent", "sett meg på vent"],
    hangUp: ["legg på", "du kan legge på", "avslutt samtalen", "avslutt anropet"],
    stop: ["stopp", "stop", "stille", "vær stille", "ti stille", "hold opp", "slutt"],
    hello: ["hei", "heisann", "hallo", "god morgen", "god dag", "god kveld", "er du der", "hører du meg", "kan du høre meg"],
    bye: ["ha det", "ha det bra", "ha det godt", "hadet", "hade", "farvel", "vi snakkes", "snakkes", "vi ses", "vi sees", "vi ses i morgen", "vi sees i morgen", "morna", "god natt", "ha en fin dag", "ha en god dag"],
    byeAfter: ["hei", "hei hei"],
    byeWhen: [],
    say: ["si", "sier", "sa", "sagt", "skriv", "skrive", "et", "uten"],
    not: ["ikke", "ingen", "intet", "ingenting", "aldri", "uten"],
    verb: { send: /send/, start: /start|sett\S* i gang/, archive: /arkiv/, settle: /ferdig/, unsettle: /åpn/, snooze: /utsett|utsatt/, stop: /stopp|stans/ },
    thread: (n, p) => comma(n, p, "i"),
    readback: {
      send: (to, m) => `Jeg sender denne meldingen til ${to}: «${m}»`,
      sendOwn: (to, n) => `Jeg sender svaret ditt til ${to}. Det er på ${n} ord.`,
      start: (w, m) => `Jeg starter en ny tråd i ${w} med denne meldingen: «${m}»`,
      startOwn: (w, n) => `Jeg starter en ny tråd i ${w} med teksten din. Den er på ${n} ord.`,
      archive: (t) => `Jeg arkiverer ${t}.`, settle: (t) => `Jeg markerer som ferdig: ${t}.`, unsettle: (t) => `Jeg åpner igjen: ${t}.`, stop: (t) => `Jeg stopper ${t}.`,
      snooze: (t, u) => `Jeg utsetter til ${u}: ${t}.`,
    },
    ask: "Skal jeg gjøre det?", askKeep: "Skal jeg sende det nå eller lagre det til senere?",
    askReply: (n) => `Skal jeg sende svaret ditt til ${n} nå eller lagre det til senere?`,
    askStart: (p) => `Skal jeg starte den nye tråden i ${p} nå eller lagre den til senere?`,
    done: { sent: /(?<!\p{L})(?:sendt|avsendt)(?!\p{L})/u, started: /(?<!\p{L})(?:startet|satt i gang)(?!\p{L})/u, archived: /(?<!\p{L})arkivert(?!\p{L})/u, settled: /(?<!\p{L})(?:markert|merket) som ferdig(?!\p{L})/u, snoozed: /(?<!\p{L})utsatt(?!\p{L})/u, stopped: /(?<!\p{L})(?:stoppet|stanset)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:ikke|ingenting|intet|ingen|aldri|vil|skal|kan|blir|når|hvis|om|før|etter|klar|klart|allerede|tidligere|ennå|enda)(?!\p{L})/u,
  },
  pl: {
    name: "Polish", tone: "Address the user as ty, and where you can, avoid forms that show the user's gender or yours.",
    // "No" is "well, yeah" in Polish and a no in English: on its own it's on no list, and a yes only inside a whole phrase.
    yes: ["tak", "tak jest", "jasne", "pewnie", "oczywiście", "dobrze", "dobra", "w porządku", "zgoda", "okej", "ok", "okay", "zgadza się", "dokładnie", "super", "świetnie", "chętnie", "może być", "jak najbardziej", "niech będzie", "no tak", "no dobra", "no jasne", "no pewnie"],
    go: ["zrób to", "zrób tak", "działaj", "dawaj", "śmiało", "kontynuuj", "potwierdzam", "potwierdź", "możesz", "możesz to zrobić", "wykonaj"],
    act: {
      send: ["wyślij", "wyślij to", "wyślij ją", "wyślij go", "wysyłaj", "wyślij wiadomość", "wyślij tę wiadomość", "wyślij odpowiedź", "wyślij tę odpowiedź", "możesz wysłać", "możesz to wysłać", "możesz ją wysłać"],
      start: ["zacznij", "rozpocznij", "uruchom", "uruchom go", "uruchom to", "rozpocznij wątek", "uruchom wątek", "startuj", "możesz zacząć"],
      archive: ["zarchiwizuj", "zarchiwizuj go", "zarchiwizuj to", "zarchiwizuj wątek", "archiwizuj"],
      stop: ["zatrzymaj go", "zatrzymaj to", "zatrzymaj wątek"],
    },
    filler: ["proszę", "proszę cię", "dziękuję", "dzięki", "teraz", "od razu", "już", "więc", "yyy", "eee", "po prostu", "i"],
    no: ["nie", "nie dziękuję", "nie dzięki", "nie rób tego", "nie wysyłaj", "nie wysyłaj tego", "nie wysyłaj jej", "jeszcze nie", "na razie nie", "lepiej nie", "raczej nie", "absolutnie nie", "nie trzeba", "anuluj", "zapomnij", "zapomnij o tym", "daj spokój", "zostaw", "zostaw to", "nieważne"],
    wait: ["czekaj", "poczekaj", "poczekaj chwilę", "zaczekaj", "chwila", "chwilę", "chwileczkę", "moment", "momencik", "nie rozłączaj się", "zostań na linii"],
    keep: ["zachowaj", "zachowaj to", "zachowaj na później", "zachowaj to na później", "zapisz", "zapisz to", "zapisz na później", "zapisz to na później", "na później", "później", "potem", "nie teraz"],
    hold: ["pauza", "zrób pauzę", "wstrzymaj rozmowę", "zawieś rozmowę", "zawieś połączenie"],
    hangUp: ["rozłącz się", "możesz się rozłączyć", "zakończ rozmowę", "zakończ połączenie"],
    stop: ["stop", "stój", "przestań", "cisza", "cicho", "bądź cicho", "dość", "wystarczy"],
    hello: ["cześć", "hej", "dzień dobry", "dobry wieczór", "halo", "witaj", "siema", "jesteś tam", "słyszysz mnie"],
    bye: ["do widzenia", "do usłyszenia", "do zobaczenia", "pa", "pa pa", "trzymaj się", "miłego dnia", "miłego wieczoru", "dobranoc", "żegnaj"],
    byeAfter: ["cześć", "hej"],
    byeWhen: ["do jutra", "na razie", "do później"],
    say: ["powiedz", "mów", "mówi", "powiedział", "powiedziała", "powiedzieć", "napisz", "napisać", "bez"],
    not: ["nie", "nigdy", "nic", "żaden", "żadna", "żadne", "żadnych", "bez", "ani"],
    verb: { send: /wysył|wyśl|wysł/, start: /rozpocz|zaczn|zaczyn|zacząć|uruchom|uruchami/, archive: /archiw/, settle: /zakończon|ukończon/, unsettle: /otwier|otworz|otwórz/, snooze: /odłoż|odłóż|odkład/, stop: /zatrzym/ },
    thread: (n, p) => (p ? `${n}, projekt ${p}` : n),
    readback: {
      send: (to, m) => `Wysyłam tę wiadomość do wątku ${to}: „${m}”`,
      sendOwn: (to, n) => `Wysyłam twoją odpowiedź do wątku ${to}. Liczba słów: ${n}.`,
      start: (w, m) => `Rozpoczynam nowy wątek w projekcie ${w} z tą wiadomością: „${m}”`,
      startOwn: (w, n) => `Rozpoczynam nowy wątek w projekcie ${w} z twoim tekstem. Liczba słów: ${n}.`,
      archive: (t) => `Archiwizuję: ${t}.`, settle: (t) => `Oznaczam jako zakończone: ${t}.`, unsettle: (t) => `Otwieram ponownie: ${t}.`, stop: (t) => `Zatrzymuję: ${t}.`,
      snooze: (t, u) => `Odkładam na później: ${t}. Termin: ${u}.`,
    },
    ask: "Czy mam to zrobić?", askKeep: "Wysłać teraz czy zachować na później?",
    askReply: (n) => `Wysłać twoją odpowiedź do wątku ${n} teraz czy zachować ją na później?`,
    askStart: (p) => `Rozpocząć nowy wątek w projekcie ${p} teraz czy zachować go na później?`,
    done: { sent: /(?<!\p{L})wysła(?:n[aey]|no|ł|ł[ao]|ł[ae]m)(?!\p{L})/u, started: /(?<!\p{L})(?:rozpoczęt[aey]|rozpoczęto|rozpocz(?:ął|ęł[ao]|ąłem|ęłam)|uruchomion[aey]|uruchomiono|uruchomił[ae]m)(?!\p{L})/u, archived: /(?<!\p{L})(?:zarchiwizowan[aey]|zarchiwizowano|zarchiwizował[ae]m)(?!\p{L})/u, settled: /(?<!\p{L})(?:oznaczon[aey]|oznaczono|oznaczył[ae]m) jako zakończon[aey](?!\p{L})/u, snoozed: /(?<!\p{L})(?:odłożon[aey]|odłożono|odłożył[ae]m)(?!\p{L})/u, stopped: /(?<!\p{L})(?:zatrzyman[aey]|zatrzymano|zatrzymał[ae]m)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:nie|nic|nigdy|żad\p{L}*|będzie|będą|będę|zostanie|zostaną|mogę|może|można|kiedy|gdy|jeśli|jeżeli|zanim|przed|po|gotow\p{L}*|już|jeszcze|wcześniej)(?!\p{L})/u,
  },
  // `folded` writes ı as i: the patterns here have only i.
  tr: {
    name: "Turkish", tone: "Address the user as siz. Say \"thread\" for a thread.",
    yes: ["evet", "tamam", "tamamdır", "olur", "peki", "tabii", "tabii ki", "tabi", "tabi ki", "elbette", "kesinlikle", "aynen", "doğru", "ok", "okay", "okey", "uygun", "harika", "iyi olur", "onaylıyorum"],
    go: ["yap", "yapın", "yapabilirsin", "yapabilirsiniz", "devam", "devam et", "devam edin", "onayla", "öyle yap", "öyle yapın"],
    act: {
      send: ["gönder", "gönderin", "onu gönder", "bunu gönder", "onu gönderin", "bunu gönderin", "mesajı gönder", "mesajı gönderin", "yanıtı gönder", "yanıtı gönderin", "cevabı gönder", "cevabı gönderin", "gönderebilirsin", "gönderebilirsiniz", "gönder gitsin", "yolla", "yollayın"],
      start: ["başlat", "başlatın", "başla", "başlayın", "başlatabilirsin", "başlatabilirsiniz", "thread'i başlat", "thread'i başlatın"],
      archive: ["arşivle", "arşivleyin", "onu arşivle", "arşivleyebilirsin", "arşivleyebilirsiniz", "thread'i arşivle"],
      stop: ["onu durdur", "onu durdurun", "thread'i durdur"],
    },
    filler: ["lütfen", "teşekkürler", "teşekkür ederim", "sağ ol", "sağ olun", "sağol", "şimdi", "hemen", "o zaman", "ee", "şey", "hadi", "haydi", "güzel", "ve"],
    no: ["hayır", "yok", "hayır teşekkürler", "yapma", "yapmayın", "gönderme", "göndermeyin", "onu gönderme", "bunu gönderme", "olmaz", "istemiyorum", "iptal", "iptal et", "iptal edin", "vazgeç", "vazgeçtim", "boş ver", "boşver", "henüz değil", "daha değil", "gerek yok", "kalsın"],
    wait: ["bekle", "bekleyin", "biraz bekle", "bir dakika", "bir saniye", "dur bir dakika", "kapatma", "kapatmayın", "hatta kal", "hatta kalın"],
    keep: ["sakla", "saklayın", "sonraya sakla", "sonrası için sakla", "sonrası için saklayın", "daha sonrası için sakla", "kaydet", "kaydedin", "sonra", "daha sonra", "şimdi değil"],
    hold: ["beklet", "beklemeye al", "beklemeye alın", "duraklat", "duraklatın", "aramayı beklet", "aramayı duraklat", "aramayı beklemeye al"],
    hangUp: ["kapat", "kapatın", "telefonu kapat", "telefonu kapatın", "aramayı kapat", "aramayı bitir", "aramayı sonlandır", "görüşmeyi bitir", "görüşmeyi sonlandır", "kapatabilirsin", "kapatabilirsiniz"],
    stop: ["dur", "durun", "sus", "susun", "yeter", "sessiz ol", "stop"],
    hello: ["merhaba", "selam", "alo", "günaydın", "iyi günler", "iyi akşamlar", "orada mısın", "orada mısınız", "beni duyuyor musun", "beni duyuyor musunuz"],
    bye: ["hoşça kal", "hoşça kalın", "hoşçakal", "hoşçakalın", "görüşürüz", "görüşmek üzere", "güle güle", "bay bay", "iyi geceler", "kendine iyi bak", "kendinize iyi bakın"],
    byeAfter: ["iyi günler", "iyi akşamlar"],
    byeWhen: [],
    say: ["dedi", "de", "diye"],
    not: ["değil", "yok", "hiç", "asla", "hayır", "olmadan"],
    // "Silme" is "don't delete": the no is inside the verb.
    notIn: /.(?:m[ae]|m[iuü]yor)/,
    verb: { send: /gönder|yolla/, start: /başla/, archive: /arşiv/, settle: /tamamland/, unsettle: /yeniden aç|tekrar aç/, snooze: /ertel/, stop: /durdur/ },
    thread: (n, p) => (p ? `${p} projesindeki ${n}` : n),
    readback: {
      send: (to, m) => `${to} thread'ine şu mesajı gönderiyorum: “${m}”`,
      sendOwn: (to, n) => `${to} thread'ine yanıtınızı gönderiyorum. ${n} kelime.`,
      start: (w, m) => `${w} projesinde şu mesajla yeni bir thread başlatıyorum: “${m}”`,
      startOwn: (w, n) => `${w} projesinde sizin metninizle yeni bir thread başlatıyorum. ${n} kelime.`,
      archive: (t) => `Arşivliyorum: ${t}.`, settle: (t) => `Tamamlandı olarak işaretliyorum: ${t}.`, unsettle: (t) => `Yeniden açıyorum: ${t}.`, stop: (t) => `Durduruyorum: ${t}.`,
      snooze: (t, u) => `Erteliyorum: ${t}. Yeni zaman: ${u}.`,
    },
    ask: "Devam edeyim mi?", askKeep: "Şimdi göndereyim mi, yoksa sonrası için saklayayım mı?",
    askReply: (n) => `${n} thread'ine yanıtınızı şimdi göndereyim mi, yoksa sonrası için saklayayım mı?`,
    askStart: (p) => `${p} projesindeki yeni thread'i şimdi başlatayım mı, yoksa sonrası için saklayayım mı?`,
    done: { sent: /(?<!\p{L})(?:gönderildi|gönderdim|gönderilmiştir|yolladim|yollandi)(?!\p{L})/u, started: /(?<!\p{L})(?:başlatildi|başlattim|başladi)(?!\p{L})/u, archived: /(?<!\p{L})(?:arşivlendi|arşivledim)(?!\p{L})/u, settled: /(?<!\p{L})tamamlandi olarak işaretle(?:ndi|dim)(?!\p{L})/u, snoozed: /(?<!\p{L})ertele(?:ndi|dim)(?!\p{L})/u, stopped: /(?<!\p{L})durdur(?:uldu|dum)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:değil|yok|hiç\p{L}*|henüz|eğer|önce|sonra|zaten|daha|hazir|\p{L}+[ae]ca[kğ]\p{L}*)(?!\p{L})/u,
  },
  // `folded` writes ँ as ं and drops the nukta: the patterns here have neither.
  hi: {
    name: "Hindi", tone: "Address the user as आप, and where you can, avoid forms that show the user's gender. Before a thread's name say only थ्रेड, never \"called\". Write Hindi in Devanagari, but every thread and project name in the letters it's written in.",
    yes: ["हाँ", "हाँ जी", "जी हाँ", "जी", "ठीक है", "ठीक", "अच्छा ठीक है", "बिल्कुल", "बिलकुल", "सही है", "सही", "ओके", "ok", "okay", "ज़रूर", "पक्का", "मंज़ूर है", "बढ़िया", "यस"],
    go: ["कर दो", "कर दीजिए", "कर दें", "करो", "करें", "कीजिए", "यह कर दो", "यह कर दीजिए", "आगे बढ़ो", "आगे बढ़ें", "आगे बढ़िए", "ऐसा करो", "ऐसा करें", "ऐसा ही करो", "जारी रखो", "जारी रखें", "कर सकते हो", "कर सकते हैं"],
    act: {
      send: ["भेज दो", "भेज दीजिए", "भेज दें", "भेजो", "भेजें", "भेजिए", "इसे भेज दो", "इसे भेज दीजिए", "इसे भेज दें", "इसे भेजो", "इसे भेजें", "यह भेज दो", "संदेश भेज दो", "संदेश भेज दीजिए", "मैसेज भेज दो", "मैसेज भेज दीजिए", "जवाब भेज दो", "जवाब भेज दीजिए", "सेंड करो", "सेंड कर दो", "सेंड कर दीजिए", "send करो", "send कर दो", "send कर दीजिए", "भेज सकते हो", "भेज सकते हैं"],
      start: ["शुरू करो", "शुरू करें", "शुरू कीजिए", "शुरू कर दो", "शुरू कर दीजिए", "इसे शुरू करो", "इसे शुरू करें", "स्टार्ट करो", "स्टार्ट कर दो"],
      archive: ["आर्काइव करो", "आर्काइव करें", "आर्काइव कर दो", "आर्काइव कर दीजिए", "इसे आर्काइव करो", "इसे आर्काइव करें", "इसे आर्काइव कर दो", "archive कर दो"],
      stop: ["इसे रोको", "इसे रोकें", "इसे रोक दो", "इसे रोक दीजिए"],
    },
    filler: ["प्लीज़", "please", "कृपया", "धन्यवाद", "शुक्रिया", "थैंक यू", "अभी", "तो", "फिर", "हम्म", "और"],
    no: ["नहीं", "नही", "ना", "न", "जी नहीं", "नहीं धन्यवाद", "बिल्कुल नहीं", "मत करो", "मत करें", "मत कीजिए", "ऐसा मत करो", "ऐसा मत करें", "ऐसा मत कीजिए", "मत भेजो", "मत भेजें", "मत भेजिए", "इसे मत भेजो", "इसे मत भेजें", "रहने दो", "रहने दीजिए", "रद्द करो", "रद्द करें", "रद्द कर दो", "रद्द कर दीजिए", "कैंसल करो", "कैंसल कर दो", "कैंसिल करो", "कैंसिल कर दो", "छोड़ो", "छोड़ दो", "ज़रूरत नहीं", "ज़रूरत नहीं है"],
    wait: ["रुको", "रुकिए", "रुकें", "ज़रा रुको", "ज़रा रुकिए", "एक मिनट", "एक मिनट रुको", "एक मिनट रुकिए", "एक सेकंड", "फ़ोन मत काटो", "फ़ोन मत काटिए", "कॉल मत काटो", "कॉल मत काटिए"],
    keep: ["बाद में", "बाद के लिए", "बाद के लिए रखो", "बाद के लिए रखें", "बाद के लिए रख लो", "बाद के लिए रख दो", "बाद के लिए रख दीजिए", "बाद के लिए सेव करो", "सेव करो", "सेव करें", "सेव कर दो", "रख लो", "अभी नहीं"],
    hold: ["होल्ड करो", "होल्ड करें", "होल्ड कीजिए", "होल्ड पर रखो", "होल्ड पर रखें", "कॉल होल्ड करो", "कॉल होल्ड पर रखो", "पॉज़ करो", "पॉज़ करें"],
    hangUp: ["फ़ोन रख दो", "फ़ोन रख दीजिए", "फ़ोन काट दो", "फ़ोन काट दीजिए", "कॉल काट दो", "कॉल काट दीजिए", "कॉल ख़त्म करो", "कॉल ख़त्म करें", "कॉल बंद करो", "कॉल बंद करें", "कॉल बंद कर दो"],
    stop: ["रुक जाओ", "रुक जाइए", "बस", "बस करो", "बस कीजिए", "चुप", "चुप रहो", "चुप हो जाओ", "स्टॉप", "stop"],
    hello: ["नमस्ते", "नमस्कार", "हेलो", "हैलो", "हाय", "सुन रहे हो", "क्या आप सुन रहे हैं", "क्या तुम सुन रहे हो", "आवाज़ आ रही है", "मेरी आवाज़ आ रही है"],
    bye: ["अलविदा", "बाय", "बाय बाय", "फिर मिलेंगे", "फिर मिलते हैं", "बाद में मिलते हैं", "फिर बात करेंगे", "फिर बात करते हैं", "बाद में बात करते हैं", "शुभ रात्रि", "गुड नाइट", "गुडबाय", "टाटा"],
    byeAfter: ["नमस्ते", "नमस्कार"],
    byeWhen: [],
    say: ["कहा", "कहो", "बोला", "बोली", "बोलो", "लिखो", "लिखा"],
    not: ["नहीं", "नही", "न", "ना", "मत", "बिना", "कभी"],
    verb: { send: /भेज|सेंड/, start: /शुरू|शुरु|स्टार्ट/, archive: /आर्काइव/, settle: /पूरा/, unsettle: /फिर से खोल|दोबारा खोल/, snooze: /टाल/, stop: /रोक/ },
    thread: (n, p) => (p ? `${p} के ${n}` : n),
    readback: {
      send: (to, m) => `यह संदेश ${to} को भेजा जाएगा: “${m}”`,
      sendOwn: (to, n) => `आपका जवाब ${to} को भेजा जाएगा। इसमें ${n} शब्द हैं।`,
      start: (w, m) => `${w} में इस संदेश के साथ नया थ्रेड शुरू किया जाएगा: “${m}”`,
      startOwn: (w, n) => `${w} में आपके टेक्स्ट से नया थ्रेड शुरू किया जाएगा। इसमें ${n} शब्द हैं।`,
      archive: (t) => `${t} को आर्काइव किया जाएगा।`, settle: (t) => `${t} को पूरा हुआ मार्क किया जाएगा।`, unsettle: (t) => `${t} को फिर से खोला जाएगा।`, stop: (t) => `${t} को रोका जाएगा।`,
      snooze: (t, u) => `${t} को ${u} तक टाला जाएगा।`,
    },
    ask: "क्या मैं यह कर दूँ?", askKeep: "अभी भेज दूँ या बाद के लिए रख लूँ?",
    askReply: (n) => `${n} के लिए आपका जवाब अभी भेज दूँ या बाद के लिए रख लूँ?`,
    askStart: (p) => `${p} में नया थ्रेड अभी शुरू कर दूँ या बाद के लिए रख लूँ?`,
    done: { sent: /भेज दिया|भेज दी|भेज दिए|भेजा गया|भेजी गई|सेंड कर दिया/, started: /शुरू कर दिया|शुरू हो गया|शुरू किया गया/, archived: /आर्काइव कर दिया|आर्काइव हो गया|आर्काइव किया गया/, settled: /पूरा (?:हुआ )?मार्क (?:कर दिया|हो गया|किया गया)/, snoozed: /टाल दिया|टाला गया/, stopped: /रोक दिया|रोका गया/ },
    notDone: /(?<![\p{L}\p{M}])(?:नहीं|नही|न|मत|जाए|जाएगा|जाएगी|अगर|जब|पहले|बाद|चुका|चुकी|तैयार)(?![\p{L}\p{M}])/u,
  },
  zh: {
    name: "Mandarin Chinese", tone: "Speak Mandarin and write simplified characters. Address the user as 你. Call a thread 对话.", tight: true,
    // Left out: "好了", "可以了" and "就这样", also "that's enough".
    yes: ["是", "是的", "对", "对的", "好", "好的", "好啊", "好呀", "行", "行的", "可以", "可以的", "没问题", "没错", "当然", "当然可以", "嗯", "嗯嗯", "确定", "确认", "同意", "ok", "okay"],
    go: ["继续", "继续吧", "请继续", "做吧", "去做吧", "就这么做", "就这样做", "执行", "执行吧"],
    act: {
      send: ["发", "发吧", "发送", "发送吧", "请发送", "发出去", "发出去吧", "发过去", "发过去吧", "可以发", "可以发了", "可以发送", "把它发出去", "把消息发出去", "发消息", "发送消息", "发送这条消息", "发送回复"],
      start: ["开始", "开始吧", "启动", "启动吧", "新建", "新建吧"],
      archive: ["归档", "归档吧", "把它归档"],
      stop: ["停掉它", "停止它", "把它停掉"],
    },
    filler: ["吧", "啊", "呀", "那", "那就", "就", "现在", "马上", "谢谢", "谢谢你", "请", "麻烦你", "呃"],
    no: ["不", "不要", "不用", "不用了", "不是", "不行", "不对", "不可以", "不好", "不发", "不发了", "别", "别发", "别发送", "先别发", "不要发", "不要发送", "先不要发", "别做", "别这样做", "不要这样做", "取消", "取消吧", "算了", "还没", "还不行", "还不要", "没事"],
    wait: ["等等", "等一下", "等一等", "先等一下", "稍等", "稍等一下", "别挂", "别挂断", "不要挂断"],
    keep: ["以后", "以后再说", "以后再发", "稍后", "稍后再发", "晚点", "晚点再发", "留着", "先留着", "留到以后", "保存", "先保存", "保存起来", "现在不要", "现在不用", "先不发"],
    hold: ["暂停", "暂停一下", "暂停通话"],
    hangUp: ["挂断", "挂断吧", "请挂断", "挂了吧", "挂掉", "挂电话", "挂断电话", "可以挂了", "结束通话"],
    stop: ["停", "停下", "停一下", "停止", "安静", "闭嘴", "别说了", "不要说了", "够了"],
    hello: ["你好", "您好", "喂", "嗨", "哈喽", "早上好", "下午好", "晚上好", "在吗", "你在吗", "听得到吗", "你听得到吗", "能听到吗", "你能听到我吗", "你能听到我说话吗"],
    bye: ["再见", "拜拜", "回头见", "下次见", "明天见", "回头聊", "下次聊", "晚安"],
    byeAfter: [],
    byeWhen: [],
    say: ["说", "说了", "说声", "说一声", "写", "写上", "写个"],
    not: ["不", "没", "别", "无", "未"],
    verb: { send: /发送|发给|发到|发出|发消息|发这条|送出/, start: /新建|开始|启动|创建/, archive: /归档/, settle: /完成/, unsettle: /重新打开/, snooze: /推迟|延后/, stop: /停止|停掉|停下/ },
    thread: (n, p) => (p ? `${p}里的“${n}”` : `“${n}”`),
    readback: {
      send: (to, m) => `我会把这条消息发送给${to}：“${m}”`,
      sendOwn: (to) => `我会把你的回复发送给${to}。`,
      start: (w, m) => `我会在${w}新建一个对话，消息是：“${m}”`,
      startOwn: (w) => `我会用你说的内容在${w}新建一个对话。`,
      archive: (t) => `我会归档${t}。`, settle: (t) => `我会把${t}标记为完成。`, unsettle: (t) => `我会重新打开${t}。`, stop: (t) => `我会停止${t}。`,
      snooze: (t, u) => `我会把${t}推迟到${u}。`,
    },
    ask: "要我继续吗？", askKeep: "现在发送，还是留到以后？",
    askReply: (n) => `现在把你的回复发送给“${n}”，还是留到以后？`,
    askStart: (p) => `现在在${p}新建对话，还是留到以后？`,
    done: { sent: /已.{0,20}发送|已经?发|发送了|发出去了|发了/, started: /已.{0,20}(?:新建|启动|开始|创建)|新建了|启动了|开始了|创建了/, archived: /已.{0,60}归档|归档了/, settled: /已.{0,60}标记为完成|标记为完成了/, snoozed: /已.{0,60}推迟|推迟了|推迟到了/, stopped: /已.{0,60}停止|停止了|停掉了/ },
    notDone: /没|未|不|会|将要|要|如果|等|之后|之前|刚才|还/,
  },
  // `folded` takes the vowel marks off and writes أ إ آ as ا, ة as ه, ى and ئ as ي, ؤ as و: the patterns here have only those.
  ar: {
    name: "Arabic", tone: "Speak clear Modern Standard Arabic from the first word, never a dialect; the user may speak any. Say محادثة for a thread, and write every thread and project name in the letters it's written in.",
    yes: ["نعم", "أجل", "أيوه", "أيوة", "أيوا", "آه", "تمام", "طيب", "حسنا", "موافق", "موافقة", "أكيد", "بالتأكيد", "بكل تأكيد", "طبعا", "ماشي", "أوكي", "أوكيه", "ok", "okay", "صحيح", "بالضبط", "ممتاز"],
    go: ["تفضل", "تفضلي", "افعل", "افعل ذلك", "افعلها", "قم بذلك", "نفذ", "نفذها", "نفذ ذلك", "استمر", "تابع", "أؤكد", "اعملها", "سويها"],
    act: {
      send: ["أرسل", "أرسلها", "أرسله", "أرسليها", "أرسل الرسالة", "أرسل الرد", "قم بإرسالها", "يمكنك إرسالها", "ابعث", "ابعثها", "ابعثه", "ابعت", "ابعتها", "ابعته", "ابعتيها", "ابعت الرسالة"],
      // "ابدأ" alone is written as "أبدا" (never) often is: on no list.
      start: ["ابدأها", "ابدأه", "ابدأ الآن", "ابدأ المحادثة", "شغلها", "شغله"],
      archive: ["أرشف", "أرشفها", "أرشفه", "أرشف المحادثة"],
      stop: ["أوقفها", "أوقفه", "أوقف المحادثة"],
    },
    filler: ["من فضلك", "لو سمحت", "شكرا", "شكرا لك", "الآن", "حالا", "فورا", "يلا", "إذن"],
    no: ["لا", "كلا", "لا شكرا", "لا تفعل", "لا تفعل ذلك", "لا تفعلها", "لا ترسل", "لا ترسلها", "لا ترسله", "لا تبعتها", "لا تبعثها", "ما تبعتها", "ما ترسلها", "متبعتهاش", "ليس بعد", "لا داعي", "مش لازم", "إلغاء", "ألغها", "ألغ ذلك", "انس الأمر", "بلاش"],
    wait: ["انتظر", "انتظري", "لحظة", "لحظة واحدة", "دقيقة", "ثانية", "استنى", "استني", "لا تغلق", "لا تغلق الخط", "لا تقفل", "ابق معي"],
    keep: ["احتفظ بها", "احتفظ به", "احتفظ بها لوقت لاحق", "احتفظ به لوقت لاحق", "احفظها", "احفظه", "احفظها لوقت لاحق", "لوقت لاحق", "لاحقا", "فيما بعد", "بعدين", "ليس الآن", "مش دلوقتي", "مو الحين"],
    hold: ["إيقاف مؤقت", "أوقف المكالمة مؤقتا", "ضع المكالمة قيد الانتظار", "ضعني على الانتظار", "علق المكالمة"],
    hangUp: ["أغلق الخط", "أغلق المكالمة", "يمكنك إغلاق الخط", "أنه المكالمة", "إنهاء المكالمة", "اقفل", "اقفل الخط", "سكر الخط"],
    stop: ["توقف", "قف", "كفى", "اسكت", "اصمت"],
    hello: ["مرحبا", "أهلا", "السلام عليكم", "ألو", "صباح الخير", "مساء الخير", "هل أنت هنا", "هل تسمعني", "تسمعني", "سامعني"],
    bye: ["مع السلامة", "وداعا", "إلى اللقاء", "باي", "باي باي", "في أمان الله", "تصبح على خير", "أراك لاحقا"],
    byeAfter: ["سلام", "السلام عليكم"],
    byeWhen: ["إلى الغد"],
    say: ["قل", "قولي", "قول", "قال", "قالت", "يقول", "اكتب", "بدون"],
    not: ["لا", "ولا", "فلا", "بلا", "لم", "ولم", "لن", "ولن", "ليس", "ليست", "مش", "مو", "غير", "دون", "بدون", "ابدا", "عدم"],
    verb: { send: /رسل|ارسال|بعث|بعت/, start: /بدا|بدء/, archive: /رشف/, settle: /مكتمل/, unsettle: /عيد فتح|عاده فتح/, snooze: /وجل|تاجيل/, stop: /وقف|ايقاف/ },
    thread: (n, p) => comma(n, p, "في"),
    readback: {
      send: (to, m) => `سأرسل هذه الرسالة إلى ${to}: «${m}»`,
      sendOwn: (to, n) => `سأرسل ردك إلى ${to}. عدد الكلمات: ${n}.`,
      start: (w, m) => `سأبدأ محادثة جديدة في ${w} بهذه الرسالة: «${m}»`,
      startOwn: (w, n) => `سأبدأ محادثة جديدة في ${w} بالنص الذي قلته. عدد الكلمات: ${n}.`,
      archive: (t) => `سأؤرشف ${t}.`, settle: (t) => `سأضع علامة مكتمل على ${t}.`, unsettle: (t) => `سأعيد فتح ${t}.`, stop: (t) => `سأوقف ${t}.`,
      snooze: (t, u) => `سأؤجل حتى ${u}: ${t}.`,
    },
    ask: "هل أنفذ ذلك؟", askKeep: "هل أرسلها الآن أم أحتفظ بها لوقت لاحق؟",
    askReply: (n) => `هل أرسل ردك إلى ${n} الآن أم أحتفظ به لوقت لاحق؟`,
    askStart: (p) => `هل أبدأ المحادثة الجديدة في ${p} الآن أم أحتفظ بها لوقت لاحق؟`,
    done: { sent: /(?<!\p{L})(?:ارسلت|ارسلتها|ارسلته|تم ارسال\p{L}*|تم الارسال|تمت الارسال)(?!\p{L})/u, started: /(?<!\p{L})(?:بدات|بداتها|تم بدء)(?!\p{L})/u, archived: /(?<!\p{L})(?:ارشفت|ارشفتها|تمت? (?:ال)?ارشفه)(?!\p{L})/u, settled: /(?<!\p{L})وضعت علامه مكتمل(?!\p{L})/u, snoozed: /(?<!\p{L})(?:اجلت|اجلتها|تم تاجيل\p{L}*)(?!\p{L})/u, stopped: /(?<!\p{L})(?:اوقفت|اوقفتها|تم ايقاف\p{L}*)(?!\p{L})/u },
    notDone: /(?<!\p{L})(?:لم|لن|لا|ليس|سوف|سيتم|اذا|عندما|حين|قبل|بعد|جاهز\p{L}*|سبق|سابقا|يمكن\p{L}*)(?!\p{L})/u,
  },
};

export const languageName = (language: CallLanguage) => WORDS[language].name;

// --- What the models are told ---

/**
 * What a call in `language` adds to each model's instructions: at the end, outside the prompt's sections (sections.ts),
 * so English instructions, and the template hash an eval pass is kept under, are as they were. Nothing for English.
 */
export function languageNote(who: "voice" | "backend", language: CallLanguage | undefined): string {
  if (!language) return "";
  const w = WORDS[language];
  const n = w.name;
  const phrases = `Say these questions exactly so: for "Shall I go ahead?", "${w.ask}"; for "Send it now, or keep it for later?", "${w.askKeep}"; for "Send your reply to NAME now, or keep it for later?", "${w.askReply("NAME")}"; for "Start it in PROJECT now, or keep it for later?", "${w.askStart("PROJECT")}".`;
  const words = `Words already in ${n}, such as a readback, are said exactly as they are. Other words these instructions or a result give in English, even "word for word" or "exactly", are said in ${n} with the same meaning: every name and number kept, nothing added or left out ("the thread called NAME" too: only NAME stays as it is). Thread and project names are said exactly as written, never translated or shortened. ${phrases}`;
  return who === "voice"
    ? `\n\nThis call is in ${n}. The user speaks ${n}, and you speak only ${n}, whatever language the briefing, a thread, a note or a result is in. ${w.tone} ${words}`
    : `\n\nThis call is in ${n}: the user speaks it, and every reply of yours is in ${n}, whatever language a result, a thread or these instructions are in. ${w.tone} ${words} A message or prompt for a thread is written in ${n}, in the user's own words, never translated. Pass names to tools as the briefing has them.`;
}

/** An opening's note names the language it opens in ("Speak first, in English"). */
export const openingIn = (note: string, language: CallLanguage | undefined) =>
  language ? note.replaceAll("Speak first, in English", `Speak first, in ${WORDS[language].name}`) : note;

// --- What the user said ---

/**
 * Lower case, with what one word is written in more than one way with made one: Turkish i and ı, Arabic's vowel marks and
 * forms of a letter, Hindi's nukta and nasal signs, and marks no one sees. Both sides of every comparison go through it.
 */
const folded = (text: string) => text.normalize("NFC").toLowerCase().replace(/i\u0307|ı/g, "i")
  .replace(/[\u064B-\u0652\u0670\u0640\u093C\u200C-\u200F]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/[ىئ]/g, "ي").replace(/ؤ/g, "و").replace(/ँ/g, "ं");
/** The traditional characters of the Chinese lists, as the simplified ones they're written in. */
const TRADITIONAL = new Map([..."對对沒没問问題题當当確确認认錯错發发過过繼继續续這这樣样麼么執执開开啟启動动歸归檔档謝谢馬马現现請请麻麻煩烦還还後后來来晚晚點点著着掛挂斷断電电話话結结暫暂靜静閉闭說说夠够聽听嗎吗見见給给條条會会個个為为標标記记"].flatMap((c, i, all) => (i % 2 ? [] : [[c, all[i + 1]] as const])));

const simplified = (language: CallLanguage, text: string) => (language === "zh" ? [...text].map((c) => TRADITIONAL.get(c) ?? c).join("") : text);

const plain = (text: string) => folded(text).replace(/[‘’]/g, "'").replace(/下さい/g, "ください")
  .replace(/[^\p{L}\p{M}\p{N}'ー]+/gu, " ").replace(/(?<!\p{L})'|'(?!\p{L})/gu, " ").replace(/\s+/g, " ").trim();

type Kind = "yes" | "go" | "filler" | "no" | "wait" | "keep" | "hold" | "hangUp" | "stop" | "hello" | "commit" | `act.${Act}`;
/** Each phrase on a language's lists, and what it can be ("send" is a verb in Danish and a yes's verb here). */
type Lexicon = { key: (text: string) => string; phrases: [string, Kind[]][] };
const LEXICONS = new Map<CallLanguage, Lexicon>();
function lexicon(language: CallLanguage): Lexicon {
  const made = LEXICONS.get(language);
  if (made) return made;
  const w = WORDS[language];
  const key = (text: string) => (w.tight ? simplified(language, plain(text)).replaceAll(" ", "") : plain(text));
  const all = new Map<string, Set<Kind>>();
  const add = (kind: Kind, phrases: readonly string[] = []) => {
    for (const p of phrases) all.set(key(p), (all.get(key(p)) ?? new Set()).add(kind));
  };
  for (const kind of ["yes", "go", "filler", "no", "wait", "keep", "hold", "hangUp", "stop", "hello"] as const) add(kind, w[kind]);
  for (const [act, phrases] of Object.entries(w.act)) add(`act.${act as Act}`, phrases);
  // Said in English in any call.
  add("yes", ["yes", "yeah", "yep"]);
  add("no", ["nope"]);
  add("act.send", ["send it"]);
  add("go", ["go ahead"]);
  add("commit", ["commit"]);
  const out: Lexicon = { key, phrases: [...all].map(([p, kinds]) => [p, [...kinds]] as [string, Kind[]]).sort((a, b) => b[0].length - a[0].length) };
  LEXICONS.set(language, out);
  return out;
}

/** The phrases `said` is made of, end to end, using only `kinds`; null when anything is left over. */
function parse(language: CallLanguage, said: string, kinds: readonly Kind[]): Set<Kind> | null {
  const { key, phrases } = lexicon(language);
  const tight = !!WORDS[language].tight;
  const text = key(said);
  if (!text) return null;
  const usable = phrases.flatMap(([p, ks]) => ks.filter((k) => kinds.includes(k)).slice(0, 1).map((k) => [p, k] as const));
  const dead = new Set<number>();
  const from = (at: number): Kind[] | null => {
    if (at >= text.length) return [];
    if (dead.has(at)) return null;
    for (const [p, k] of usable) {
      if (!text.startsWith(p, at)) continue;
      const end = at + p.length;
      if (!tight && end < text.length && text[end] !== " ") continue;
      const rest = from(tight ? end : end + 1);
      if (rest) return [k, ...rest];
    }
    dead.add(at);
    return null;
  };
  const found = from(0);
  return found && new Set(found);
}

/**
 * Every English word the checks read as agreement, or as an order to send, start or commit. Some are words of the
 * language ("send" is Danish, "so" and "also" German), so in a turn that isn't wholly on its lists they're disarmed: a
 * word joiner after the first letter, which is never seen or said, and no pattern matches across.
 */
const AGREEMENT = /\b(?:yes|yeah|yep|yup|sure|ok|okay|go|do|send|sending|start|starting|please|confirm|confirmed|correct|absolutely|definitely|sounds|make|commit|committing|apply|lock|fine|alright|right|works|that'll|whatever)\b/gi;
const disarmed = (said: string) => said.replace(AGREEMENT, (w) => `${w[0]}\u2060${w.slice(1)}`);

/** What a check was given, as it was said: for words that are kept or shown. */
export const asWritten = (checked: string) => checked.replaceAll("\u2060", "");

/** Whether `said` ends with a goodbye of the user's own. */
function goodbyeIn(language: CallLanguage, said: string): boolean {
  const w = WORDS[language];
  const { key } = lexicon(language);
  const text = key(said);
  const endsWith = (p: string) => text === p || text.endsWith(w.tight ? p : ` ${p}`);
  const before = (p: string) => text.slice(0, text.length - p.length).trim();
  const say = w.say.map(key);
  const theirs = (b: string) => say.some((s) => (w.tight ? b.endsWith(s) : b.split(" ").slice(-4).includes(s)));
  const bye = w.bye.map(key).filter(endsWith).sort((a, b) => b.length - a.length)[0];
  if (bye) return !theirs(before(bye));
  const when = w.byeWhen.map(key).filter((p) => text !== p && endsWith(p))[0];
  if (when) return key(said.trim().split(/(?<=[.!?。！？؟।])\s+/).at(-1)!) === when || !!parse(language, before(when), ["yes", "filler"]);
  const after = w.byeAfter.map(key).filter((p) => text !== p && endsWith(p))[0];
  return !!after && !theirs(before(after)) && !parse(language, before(after), ["hello"]);
}

/** What the user said, as the checks that read English are to take it (see the top). `said` itself for English. */
export function heardAs(language: CallLanguage | undefined, said: string): string {
  if (!language || !said.trim()) return said;
  const words = said.replace(/\[[^\][\n]{0,40}(?:\]|$)/g, " ").trim();
  if (!words) return said;
  if (goodbyeIn(language, words)) return `${disarmed(words).replace(/[\s.,!?。、！？،؟।]+$/, "")}. Goodbye.`;
  // A question is never an answer, nor is anything said with one.
  if (/[?？؟]/.test(words)) return parse(language, words, ["hello"]) ? "Hello?" : disarmed(words);
  const has = (kinds: Kind[], one: Kind[]) => {
    const found = parse(language, words, kinds);
    return found && one.some((k) => found.has(k)) ? found : null;
  };
  if (has(["stop", "filler"], ["stop"])) return "Stop.";
  if (has(["hold", "filler", "yes"], ["hold"])) return "Hold.";
  if (has(["hangUp", "filler", "yes"], ["hangUp"])) return "Hang up.";
  if (has(["keep", "no", "filler"], ["keep"])) return "Keep it for later.";
  const no = has(["no", "wait", "stop", "filler"], ["no", "wait"]);
  if (no) return no.has("wait") ? "No, wait." : "No.";
  if (has(["commit", "filler", "yes"], ["commit"])) return "Commit.";
  const acts = Object.keys(WORDS[language].act).map((a) => `act.${a}` as Kind);
  const yes = has(["yes", "go", "filler", ...acts], ["yes", "go", ...acts]);
  if (yes) {
    const which = acts.filter((a) => yes.has(a));
    // "Stop it" alone may be a no; two different orders at once aren't an answer to one readback.
    if (which.length > 1 || (yes.has("act.stop") && !yes.has("yes") && !yes.has("go"))) return disarmed(words);
    return which[0] ? `Yes, ${which[0].slice(4)} it.` : yes.has("go") ? "Yes, go ahead." : "Yes.";
  }
  if (has(["hello", "filler"], ["hello"])) return "Hello.";
  return disarmed(words);
}

/** Whether words come with a space before them in what the user said. */
export const spacedWords = (language: CallLanguage) => !WORDS[language].tight;

/** Whether `said`, which nothing on the lists matches yet, could be a yes stopped inside its last word ("Tak, wyś"). */
export function cutShort(language: CallLanguage, said: string): boolean {
  if (!spacedWords(language) || !/[\p{L}\p{M}]\s*$/u.test(said) || asWritten(heardAs(language, said)) !== said.trim()) return false;
  const kinds = ["yes", "go", "filler", ...Object.keys(WORDS[language].act).map((a) => `act.${a}` as Kind)] as Kind[];
  const { key, phrases } = lexicon(language);
  const text = key(said);
  return phrases.some(([p, ks]) => ks.some((k) => kinds.includes(k)) && [...text.matchAll(/^| /g)].some((m) => {
    const at = m.index + m[0].length;
    const rest = text.slice(at);
    return rest.length > 0 && p.length > rest.length && p.startsWith(rest) && (at === 0 || !!parse(language, text.slice(0, at), kinds));
  }));
}

// --- What the voice said ---

const SPACELESS = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Hangul}`;
const SPLIT = new RegExp(`[${SPACELESS}]|(?:(?![${SPACELESS}])[\\p{L}\\p{M}\\p{N}])+`, "gu");
/** Words, or characters where a script has no steady spaces between words, so a name is found inside "Fast-Laneに". */
const tokens = (text: string): string[] => folded(text.normalize("NFKC")).match(SPLIT) ?? [];

/** Where `part` begins in `all`, run on, each time. */
const places = (all: string[], part: string[]) => (part.length ? all.flatMap((_, i) => (part.every((t, j) => all[i + j] === t) ? [i] : [])) : []);

/** The longest run of `want` found in order in `said`. */
function inOrder(want: string[], said: string[]): number {
  const row = new Array<number>(said.length + 1).fill(0);
  for (const t of want) {
    let diagonal = 0;
    for (let j = 1; j <= said.length; j++) {
      const above = row[j];
      row[j] = t === said[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      diagonal = above;
    }
  }
  return row[said.length];
}
const share = (want: string[], said: string[]) => (want.length ? inOrder(want, said) / want.length : 1);

/** Where each saying of `name` ends in `said` (tokens), leaving out one that is part of a longer name in `others`. */
function namedAt(said: string[], name: string, others: readonly string[]): number[] {
  const mine = tokens(name);
  const longer = others.map(tokens).filter((o) => o.length > mine.length).flatMap((o) => places(o, mine).flatMap((k) => places(said, o).map((i) => i + k)));
  return places(said, mine).filter((i) => !longer.includes(i)).map((i) => i + mine.length);
}

/** The last question in `spoken`, or "" (Spanish opens one with ¿). */
const lastQuestion = (spoken: string) => spoken.split(/(?<=[.!?。！？؟।])\s*|\n|(?=¿)/u).map((s) => s.trim()).filter((s) => /[?？؟]["'”’»」]*$/.test(s)).at(-1) ?? "";
const tightly = (language: CallLanguage, text: string) => (WORDS[language].tight ? simplified(language, folded(text)).replaceAll(" ", "") : folded(text));
const otherVerb = (language: CallLanguage, text: string, act: Act) =>
  (Object.keys(WORDS[language].verb) as Act[]).some((a) => a !== act && WORDS[language].verb[a].test(tightly(language, text)));

export type ToldChange = { action: string; readback: string; names: string[]; message?: string };

/**
 * Whether the voice, in `spoken` (since the change was proposed, up to the user's answer), told them what a yes would do:
 * null if so, else why not. Every name said whole, not as part of another thread's (`others`); the change's own verb with
 * it; and the last question asked was about it: the app's own, or one with its verb and no other's. `whole`: at the level
 * where the readback must be heard in full, the message too, every "not" in it included. `bare`: the answer was only a yes,
 * with nothing of what to do, so the question must have been asked: "はい" and "네" are also said just to show one listens.
 */
export function toldIn(language: CallLanguage, change: ToldChange, spoken: string, o: { whole: boolean; bare: boolean; others: readonly string[] }): "unsaid" | "unasked" | null {
  const act = ACT_OF[change.action];
  if (!act || !change.names.length) return "unsaid";
  const said = tokens(spoken);
  const ends = change.names.map((n) => namedAt(said, n, o.others));
  if (ends.some((e) => !e.length)) return "unsaid";
  // The verb, before the message's own words: with the names, or within a few words after them (Japanese, Korean).
  const head = said.slice(0, Math.max(...ends.map((e) => e[0])) + 14).join(" ");
  if (!WORDS[language].verb[act].test(tightly(language, head))) return "unsaid";
  if (o.whole) {
    const want = tokens(change.readback);
    if (share(want, said) < 0.9) return "unsaid";
    const nots = (text: string) => WORDS[language].tight
      ? WORDS[language].not.reduce((n, x) => n + tightly(language, text).split(x).length - 1, 0)
      : tokens(text).filter((t) => WORDS[language].not.some((n) => folded(n) === t) || WORDS[language].notIn?.test(t)).length;
    if (nots(spoken) < nots(change.readback)) return "unsaid";
  }
  const question = lastQuestion(spoken);
  if (!question) return o.bare ? "unasked" : null;
  const { ask, askKeep, verb } = WORDS[language];
  const ours = [ask, askKeep].some((q) => share(tokens(q), tokens(question)) >= 0.75);
  return !otherVerb(language, question, act) && (ours || verb[act].test(tightly(language, question))) ? null : "unasked";
}

/**
 * Whether the voice, in `spoken`, last asked whether to send this kept reply, or start this kept prompt, now: the app's
 * own question (`askReply`, `askStart`), with its name or project, and no other thread named.
 */
export function asksKeptIn(language: CallLanguage, spoken: string, kept: { start: boolean; name: string; project: string }, others: readonly string[]): boolean {
  const question = lastQuestion(spoken);
  const w = WORDS[language];
  const project = projectOf(kept.project)[0];
  const name = kept.start ? project : kept.name;
  if (!question || !name) return false;
  const said: string[] = tokens(question);
  if (!namedAt(said, name, others).length) return false;
  if (!kept.start && others.some((o) => tokens(o).join(" ") !== tokens(name).join(" ") && tokens(o).length >= tokens(name).length && namedAt(said, o, []).length)) return false;
  if (!w.tight && w.not.some((n) => said.includes(folded(n)))) return false;
  return share(tokens(kept.start ? w.askStart(name) : w.askReply(name)), said) >= 0.7;
}

/** How long a line is in a language, beside the English for it; 0.85 where none is given. */
const LENGTH: Partial<Record<CallLanguage, number>> = { ja: 0.4, ko: 0.4, zh: 0.3, ar: 0.7 };
/** The rough share of `line` (the app's English words) that `spoken` has had time to say: its length, as speech goes. */
export const saidAbout = (language: CallLanguage, line: string, spoken: string) =>
  spoken.trim().length / Math.max(1, line.trim().length * (LENGTH[language] ?? 0.85));

// --- The app's readbacks ---

const projectOf = (group: string): string[] => (/^(?:no|unknown) project$/i.test(group.trim()) ? [""] : group.split(/,? on /i).map((s) => s.trim()));
/** "expo, on Quartz" as said in another language: "expo, Quartz". */
const placed = (group: string) => projectOf(group).filter(Boolean).join(", ");

/** What a readback in another language needs of a change; none (`null`) for one it has no words for, which waits for a tap. */
export type ReadbackOf = {
  action: string;
  targets: { handle: string; group?: string }[];
  place?: string;
  /** Said with the place, as names are: a launch profile that isn't the usual one, a model. */
  using?: string[];
  message?: string;
  /** Words the user dictated or kept, already heard back: said by their length, not read. */
  own?: number;
  until?: { at: Date; zone?: string | null };
};

export function readbackIn(language: CallLanguage, c: ReadbackOf): string | null {
  const w = WORDS[language];
  const act = ACT_OF[c.action];
  if (!act) return null;
  const thread = (t: { handle: string; group?: string }) => w.thread(t.handle, placed(t.group ?? "").split(", ").some((p) => t.handle.endsWith(` in ${p}`)) ? "" : placed(t.group ?? ""));
  const list = c.targets.map(thread).join("; ");
  if (act === "start") {
    if (!c.place) return null;
    const where = `${placed(c.place) || c.place}${c.using?.length ? ` (${c.using.join(", ")})` : ""}`;
    return c.own !== undefined ? w.readback.startOwn(where, c.own) : c.message ? w.readback.start(where, c.message) : null;
  }
  if (!c.targets.length) return null;
  if (act === "send") {
    if (c.targets.length !== 1) return null;
    return c.own !== undefined ? w.readback.sendOwn(list, c.own) : c.message ? w.readback.send(list, c.message) : null;
  }
  if (act === "snooze") {
    if (!c.until) return null;
    const { at, zone } = c.until;
    return w.readback.snooze(list, at.toLocaleString(language, { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", ...(zone ? { timeZone: zone } : {}) }));
  }
  return w.readback[act](list);
}

export const askIn = (language: CallLanguage, keep = false) => (keep ? WORDS[language].askKeep : WORDS[language].ask);

// --- What the voice claims ---

/**
 * claims.ts's `claimsIn` in another language: the voice's sentences that are over, each with what it says was done. Only a
 * claim the session holds against a change it knows of (`judgeClaims`), so a thread's own news isn't corrected.
 */
export function claimsInLanguage(language: CallLanguage, text: string, complete = false): { sentence: string; said: Said[] }[] {
  const w = WORDS[language];
  const parts = text.replace(/“[^”]*”?|"[^"]*"?|„[^“”]*[“”]?|«[^»]*»?|「[^」]*」?/g, " ").split(/(?<=[.!?。！？؟।])\s*/);
  const over = complete || /[.!?。！？؟।]\s*$/.test(text) ? parts : parts.slice(0, -1);
  return over.filter((s) => s.trim()).map((s) => {
    const sentence = s.trim();
    const low = simplified(language, folded(sentence));
    if (/[?？؟]$/.test(sentence) || w.notDone.test(low)) return { sentence, said: [] };
    return { sentence, said: (Object.entries(w.done) as [Claim, RegExp][]).filter(([, re]) => re.test(low)).map(([claim]) => ({ claim, own: true })) };
  });
}
