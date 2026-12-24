import { sanitizeText } from '@inlet/shared';
import { markdownToBlocks, resolveLanguage, type Content } from '@inlet/shared/email';
import { apiError } from '../../lib/errors.js';
import type { TemplatePurpose } from './templates.js';

/**
 * Starter templates (EM-423), added when chosen and never by themselves. They are written in English,
 * French, German and Spanish; a database in another default language gets the English text to translate.
 * Every one is ready to send but for its example.com addresses and the facts it leaves to its author, and
 * a test holds each to the checks of EM-440 without a warning.
 */

type ByLanguage<T> = { en: T; fr: T; de: T; es: T };
type Text = { subject: string; preheader: string; body: string };
type Starter = {
  id: string;
  /** In English, as the interface is. */
  name: string;
  description: string;
  purpose: TemplatePurpose;
  /** An example shows in previews, so one that holds words exists in each language. */
  values?: { key: string; required: boolean; example: string | ByLanguage<string> }[];
  texts: ByLanguage<Text>;
};

const value = (key: string, example: string | ByLanguage<string>, required = true) => ({ key, required, example });

export const STARTERS: readonly Starter[] = [
  {
    id: 'product-launch',
    name: 'Product launch',
    description: 'Announces something new: what it does, who it helps and where to start.',
    purpose: 'campaign',
    texts: {
      en: {
        subject: 'New: work without a connection',
        preheader: 'Your files open anywhere, and sync when you are back',
        body: `:::hero
# Offline mode is here

Your work no longer stops where the network does.

[CTA: See how it works -> https://example.com/offline]
:::

Hello {{first_name | "there"}},

From today you can open, edit and create files without a connection. What you change is kept on your device, and sent as soon as you are back online.

## What changes for you

- **Open anything recent.** The files of the last 30 days are always on your device.
- **Keep the rest at hand.** Mark a file to have it with you, whatever its age.
- **Never lose an edit.** When two people changed the same file, you choose which text stays.

It is on for every account. There is nothing to install.

If something does not work as you expect, reply to this message. We read every answer.`,
      },
      fr: {
        subject: 'Nouveau\u00a0: travaillez sans connexion',
        preheader: 'Vos fichiers s’ouvrent partout et se synchronisent à votre retour',
        body: `:::hero
# Le mode hors ligne est là

Votre travail ne s’arrête plus là où s’arrête le réseau.

[CTA: Voir comment ça marche -> https://example.com/offline]
:::

Bonjour {{first_name | "à vous"}},

Dès aujourd’hui, vous pouvez ouvrir, modifier et créer des fichiers sans connexion. Vos modifications restent sur votre appareil et partent dès que vous êtes de nouveau en ligne.

## Ce qui change pour vous

- **Ouvrez vos fichiers récents.** Ceux des 30 derniers jours sont toujours sur votre appareil.
- **Gardez les autres à portée de main.** Marquez un fichier pour l’avoir avec vous, quel que soit son âge.
- **Ne perdez aucune modification.** Si deux personnes ont changé le même fichier, vous choisissez le texte à garder.

Le mode hors ligne est activé sur tous les comptes. Il n’y a rien à installer.

Si quelque chose ne marche pas comme prévu, répondez à ce message. Nous lisons toutes les réponses.`,
      },
      de: {
        subject: 'Neu: Arbeiten ohne Verbindung',
        preheader: 'Ihre Dateien öffnen sich überall und werden später abgeglichen',
        body: `:::hero
# Der Offline-Modus ist da

Ihre Arbeit endet nicht mehr dort, wo das Netz endet.

[CTA: So funktioniert es -> https://example.com/offline]
:::

Guten Tag{% if first_name %} {{first_name}}{% endif %},

ab heute können Sie Dateien ohne Verbindung öffnen, bearbeiten und anlegen. Ihre Änderungen bleiben auf Ihrem Gerät und werden übertragen, sobald Sie wieder online sind.

## Was sich für Sie ändert

- **Aktuelles ist immer dabei.** Die Dateien der letzten 30 Tage liegen auf Ihrem Gerät.
- **Anderes nehmen Sie mit.** Markieren Sie eine Datei, um sie unabhängig vom Alter dabeizuhaben.
- **Keine Änderung geht verloren.** Haben zwei Personen dieselbe Datei geändert, wählen Sie, welcher Text bleibt.

Der Offline-Modus ist für alle Konten eingeschaltet. Sie müssen nichts installieren.

Wenn etwas nicht wie erwartet funktioniert, antworten Sie auf diese Nachricht. Wir lesen jede Antwort.`,
      },
      es: {
        subject: 'Novedad: trabaje sin conexión',
        preheader: 'Sus archivos se abren en cualquier lugar y se sincronizan después',
        body: `:::hero
# Ya puede trabajar sin conexión

Su trabajo ya no se detiene donde termina la red.

[CTA: Ver cómo funciona -> https://example.com/offline]
:::

Hola, {{first_name | "buenos días"}}:

Desde hoy puede abrir, modificar y crear archivos sin conexión. Sus cambios se guardan en su dispositivo y se envían en cuanto vuelve a conectarse.

## Qué cambia para usted

- **Abra lo más reciente.** Los archivos de los últimos 30 días están siempre en su dispositivo.
- **Lleve también los demás.** Marque un archivo para tenerlo con usted, sea cual sea su fecha.
- **No pierda ningún cambio.** Si dos personas modificaron el mismo archivo, usted elige qué texto se conserva.

Está activado en todas las cuentas. No hay nada que instalar.

Si algo no funciona como espera, responda a este mensaje. Leemos todas las respuestas.`,
      },
    },
  },
  {
    id: 'founder-note',
    name: 'Note from the founder',
    description: 'A plain letter from one person: no picture, no button, one question.',
    purpose: 'campaign',
    texts: {
      en: {
        subject: 'A question about how you work',
        preheader: 'It takes one sentence to answer',
        body: `Hello {{first_name | "there"}},

I started this company because I was tired of losing an hour a day to small things. I would like to know which ones are left for you.

**What is the one task you still do by hand, and wish you did not?**

Reply to this message with a sentence or two. It comes to me, not to a form. I answer everyone, and what you write decides what we build next.

Thank you for your time,

{{sender_name}}`,
      },
      fr: {
        subject: 'Une question sur votre façon de travailler',
        preheader: 'Une phrase suffit pour y répondre',
        body: `Bonjour {{first_name | "à vous"}},

J’ai créé cette entreprise parce que je perdais une heure par jour en petites tâches. J’aimerais savoir lesquelles il vous reste.

**Quelle tâche faites-vous encore à la main, alors que vous aimeriez vous en passer\u00a0?**

Répondez à ce message en une phrase ou deux. Votre réponse arrive chez moi, pas dans un formulaire. Je réponds à tout le monde, et ce que vous écrivez décide de ce que nous construirons ensuite.

Merci du temps que vous y consacrez,

{{sender_name}}`,
      },
      de: {
        subject: 'Eine Frage dazu, wie Sie arbeiten',
        preheader: 'Ein Satz genügt als Antwort',
        body: `Guten Tag{% if first_name %} {{first_name}}{% endif %},

ich habe dieses Unternehmen gegründet, weil mich kleine Aufgaben jeden Tag eine Stunde gekostet haben. Ich möchte wissen, welche davon Ihnen geblieben sind.

**Welche Aufgabe erledigen Sie noch von Hand, obwohl Sie gern darauf verzichten würden?**

Antworten Sie auf diese Nachricht mit ein oder zwei Sätzen. Ihre Antwort kommt bei mir an, nicht in einem Formular. Ich antworte allen, und was Sie schreiben, entscheidet, was wir als Nächstes bauen.

Vielen Dank für Ihre Zeit

{{sender_name}}`,
      },
      es: {
        subject: 'Una pregunta sobre su forma de trabajar',
        preheader: 'Basta una frase para responder',
        body: `Hola, {{first_name | "buenos días"}}:

Fundé esta empresa porque perdía una hora al día en tareas pequeñas. Me gustaría saber cuáles le quedan a usted.

**¿Qué tarea sigue haciendo a mano y preferiría no hacer?**

Responda a este mensaje con una o dos frases. Su respuesta me llega a mí, no a un formulario. Contesto a todo el mundo, y lo que escriba decide qué construiremos después.

Gracias por su tiempo,

{{sender_name}}`,
      },
    },
  },
  {
    id: 'targeted-offer',
    name: 'Targeted offer',
    description: 'An offer for people chosen by a segment, with what it is, until when and what follows.',
    purpose: 'campaign',
    texts: {
      en: {
        subject: 'Three months of the Team plan at half price',
        preheader: 'For accounts that move to Team before January 31',
        body: `# Try the Team plan at half price

Hello {{first_name | "there"}},

You already use shared folders. The Team plan adds what usually comes next: roles, comments on every file, and a history of 12 months.

:::callout
**The offer:** 50% off for three months, for accounts that move to Team before January 31.
:::

[CTA: See the Team plan -> https://example.com/team]

After three months the plan continues at its normal price, and we write to you a week before. You can go back to your current plan at any time and keep your files.`,
      },
      fr: {
        subject: 'Trois mois de la formule Équipe à moitié prix',
        preheader: 'Pour les comptes qui passent à la formule Équipe avant le 31 janvier',
        body: `# Essayez la formule Équipe à moitié prix

Bonjour {{first_name | "à vous"}},

Vous utilisez déjà les dossiers partagés. La formule Équipe ajoute ce qui vient souvent ensuite\u00a0: des rôles, des commentaires sur chaque fichier et un historique de 12 mois.

:::callout
**L’offre\u00a0:** 50\u00a0% de réduction pendant trois mois, pour les comptes qui passent à la formule Équipe avant le 31 janvier.
:::

[CTA: Voir la formule Équipe -> https://example.com/team]

Après trois mois, la formule continue à son prix habituel, et nous vous écrirons une semaine avant. Vous pouvez revenir à votre formule actuelle à tout moment et garder vos fichiers.`,
      },
      de: {
        subject: 'Drei Monate Team-Tarif zum halben Preis',
        preheader: 'Für Konten, die vor dem 31. Januar wechseln',
        body: `# Der Team-Tarif zum halben Preis

Guten Tag{% if first_name %} {{first_name}}{% endif %},

Sie nutzen bereits geteilte Ordner. Der Team-Tarif ergänzt, was meist als Nächstes gebraucht wird: Rollen, Kommentare zu jeder Datei und einen Verlauf von 12 Monaten.

:::callout
**Das Angebot:** 50\u00a0% Rabatt für drei Monate, für Konten, die vor dem 31. Januar zum Team-Tarif wechseln.
:::

[CTA: Team-Tarif ansehen -> https://example.com/team]

Nach drei Monaten läuft der Tarif zum normalen Preis weiter. Eine Woche vorher schreiben wir Ihnen. Sie können jederzeit zu Ihrem jetzigen Tarif zurückkehren und behalten Ihre Dateien.`,
      },
      es: {
        subject: 'Tres meses del plan Equipo a mitad de precio',
        preheader: 'Para las cuentas que cambien al plan Equipo antes del 31 de enero',
        body: `# Pruebe el plan Equipo a mitad de precio

Hola, {{first_name | "buenos días"}}:

Usted ya utiliza carpetas compartidas. El plan Equipo añade lo que suele venir después: roles, comentarios en cada archivo y un historial de 12 meses.

:::callout
**La oferta:** un 50\u00a0% de descuento durante tres meses, para las cuentas que cambien al plan Equipo antes del 31 de enero.
:::

[CTA: Ver el plan Equipo -> https://example.com/team]

Pasados tres meses, el plan continúa a su precio habitual, y le escribiremos una semana antes. Puede volver a su plan actual en cualquier momento y conservar sus archivos.`,
      },
    },
  },
  {
    id: 'win-back',
    name: 'Win-back',
    description: 'To people who stopped coming: what changed since, and an easy way to say no.',
    purpose: 'campaign',
    texts: {
      en: {
        subject: 'What changed while you were away',
        preheader: 'Three things people asked for, and your work as you left it',
        body: `# Your work is where you left it

Hello {{first_name | "there"}},

You have not signed in for a while. Since then we finished three things people often asked for:

1. **It opens twice as fast,** on old phones too.
2. **Search reads inside files,** not only their names.
3. **You can export everything** in one press, in formats other tools read.

[CTA: Pick up where you stopped -> https://example.com/sign-in]

Was something missing? Reply and tell us what. If you no longer need these messages, the link below stops them.`,
      },
      fr: {
        subject: 'Ce qui a changé en votre absence',
        preheader: 'Trois demandes fréquentes, et votre travail tel que vous l’avez laissé',
        body: `# Votre travail vous attend

Bonjour {{first_name | "à vous"}},

Votre dernière connexion remonte à un moment. Depuis, nous avons terminé trois choses que l’on nous demandait souvent\u00a0:

1. **L’ouverture est deux fois plus rapide,** même sur un ancien téléphone.
2. **La recherche lit le contenu des fichiers,** et plus seulement leur nom.
3. **Vous pouvez tout exporter** en un geste, dans des formats que d’autres outils lisent.

[CTA: Reprendre où vous en étiez -> https://example.com/sign-in]

Il vous manquait quelque chose\u00a0? Répondez et dites-nous quoi. Si vous n’avez plus besoin de ces messages, le lien ci-dessous permet de ne plus les recevoir.`,
      },
      de: {
        subject: 'Was sich inzwischen geändert hat',
        preheader: 'Drei häufige Wünsche sind erfüllt, und Ihre Arbeit ist noch da',
        body: `# Machen Sie dort weiter, wo Sie aufgehört haben

Guten Tag{% if first_name %} {{first_name}}{% endif %},

Sie haben sich länger nicht angemeldet. Seitdem haben wir drei Dinge fertiggestellt, nach denen wir oft gefragt wurden:

1. **Der Start ist doppelt so schnell,** auch auf älteren Telefonen.
2. **Die Suche liest in den Dateien,** nicht nur deren Namen.
3. **Sie können alles exportieren,** mit einem Klick und in Formaten, die andere Programme lesen.

[CTA: Weiterarbeiten -> https://example.com/sign-in]

Hat Ihnen etwas gefehlt? Antworten Sie und sagen Sie uns, was. Wenn Sie diese Nachrichten nicht mehr brauchen, können Sie sie über den Link unten abbestellen.`,
      },
      es: {
        subject: 'Lo que ha cambiado en su ausencia',
        preheader: 'Tres peticiones frecuentes, y su trabajo tal como lo dejó',
        body: `# Su trabajo sigue donde lo dejó

Hola, {{first_name | "buenos días"}}:

Hace tiempo que no inicia sesión. Desde entonces hemos terminado tres cosas que nos pedían a menudo:

1. **Se abre el doble de rápido,** también en teléfonos antiguos.
2. **La búsqueda lee dentro de los archivos,** no solo sus nombres.
3. **Puede exportarlo todo** con una pulsación, en formatos que leen otras herramientas.

[CTA: Continuar donde lo dejó -> https://example.com/sign-in]

¿Le faltaba algo? Responda y díganos qué. Si ya no necesita estos mensajes, puede darse de baja con el enlace de abajo.`,
      },
    },
  },
  {
    id: 'weekly-digest',
    name: 'Weekly digest',
    description: 'A regular issue: one main story, a few short ones and a last word.',
    purpose: 'newsletter',
    texts: {
      en: {
        subject: 'This week: a faster search, and two guides',
        preheader: 'A four-minute read',
        body: `Hello {{first_name | "there"}}, here is what happened this week.

## Search answers in half the time

We rewrote the index from the ground up. Large accounts feel it most: a search that took two seconds now takes less than one.

[Read how we did it](https://example.com/blog/search)

---

## In short

- [A guide to shared folders](https://example.com/guides/folders), with the rights each role has.
- [Ten shortcuts worth learning](https://example.com/guides/shortcuts). The third one saves the most time.
- Maintenance on Sunday from 6:00 to 6:30 UTC. Your files stay readable.

---

## A question from a reader

> Can I move a folder to another team without losing its history?

Yes. Open the folder, choose Move, and pick the team. The history goes with it, and people who had access are told.

See you next week.`,
      },
      fr: {
        subject: 'Cette semaine\u00a0: une recherche plus rapide et deux guides',
        preheader: 'Quatre minutes de lecture',
        body: `Bonjour {{first_name | "à vous"}}, voici ce qui s’est passé cette semaine.

## La recherche répond deux fois plus vite

Nous avons réécrit l’index en partant de zéro. La différence se sent surtout sur les grands comptes\u00a0: une recherche qui prenait deux secondes en prend maintenant moins d’une.

[Lire comment nous avons fait](https://example.com/blog/search)

---

## En bref

- [Un guide des dossiers partagés](https://example.com/guides/folders), avec les droits de chaque rôle.
- [Dix raccourcis à connaître](https://example.com/guides/shortcuts). Le troisième fait gagner le plus de temps.
- Maintenance dimanche de 6\u00a0h à 6\u00a0h\u00a030 UTC. Vos fichiers restent lisibles.

---

## Une question d’un lecteur

> Puis-je déplacer un dossier vers une autre équipe sans perdre son historique\u00a0?

Oui. Ouvrez le dossier, choisissez Déplacer, puis l’équipe. L’historique suit, et les personnes qui avaient accès sont prévenues.

À la semaine prochaine.`,
      },
      de: {
        subject: 'Diese Woche: schnellere Suche und zwei Anleitungen',
        preheader: 'Vier Minuten Lesezeit',
        body: `Guten Tag{% if first_name %} {{first_name}}{% endif %}, das ist diese Woche passiert.

## Die Suche antwortet doppelt so schnell

Wir haben den Index von Grund auf neu geschrieben. Große Konten merken es am meisten: Eine Suche, die zwei Sekunden dauerte, braucht jetzt weniger als eine.

[Lesen Sie, wie wir vorgegangen sind](https://example.com/blog/search)

---

## Kurz gemeldet

- [Eine Anleitung zu geteilten Ordnern](https://example.com/guides/folders) mit den Rechten jeder Rolle.
- [Zehn nützliche Tastenkürzel](https://example.com/guides/shortcuts). Das dritte spart die meiste Zeit.
- Wartung am Sonntag von 6:00 bis 6:30 Uhr UTC. Ihre Dateien bleiben lesbar.

---

## Eine Leserfrage

> Kann ich einen Ordner in ein anderes Team verschieben, ohne seinen Verlauf zu verlieren?

Ja. Öffnen Sie den Ordner, wählen Sie „Verschieben“ und dann das Team. Der Verlauf zieht mit um, und alle, die Zugriff hatten, werden benachrichtigt.

Bis nächste Woche.`,
      },
      es: {
        subject: 'Esta semana: una búsqueda más rápida y dos guías',
        preheader: 'Cuatro minutos de lectura',
        body: `Hola, {{first_name | "buenos días"}}. Esto es lo que ha pasado esta semana.

## La búsqueda responde en la mitad de tiempo

Hemos reescrito el índice desde cero. Las cuentas grandes lo notan más: una búsqueda que tardaba dos segundos ahora tarda menos de uno.

[Lea cómo lo hicimos](https://example.com/blog/search)

---

## En breve

- [Una guía de las carpetas compartidas](https://example.com/guides/folders), con los permisos de cada rol.
- [Diez atajos que conviene aprender](https://example.com/guides/shortcuts). El tercero es el que más tiempo ahorra.
- Mantenimiento el domingo de 6:00 a 6:30 UTC. Podrá seguir leyendo sus archivos.

---

## La pregunta de un lector

> ¿Puedo mover una carpeta a otro equipo sin perder su historial?

Sí. Abra la carpeta, elija Mover y después el equipo. El historial se conserva, y se avisa a quienes tenían acceso.

Hasta la próxima semana.`,
      },
    },
  },
  {
    id: 'receipt',
    name: 'Receipt',
    description: 'What was paid, when, and where the invoice is. Sent by your backend after a payment.',
    purpose: 'transactional',
    values: [
      value('order', 'A-1042'),
      value('item', { en: 'Team plan, 5 people', fr: 'Formule Équipe, 5 personnes', de: 'Team-Tarif, 5 Personen', es: 'Plan Equipo, 5 personas' }),
      value('total', { en: '€45.00', fr: '45,00\u00a0€', de: '45,00\u00a0€', es: '45,00\u00a0€' }),
      value('paid_on', { en: 'December 23, 2026', fr: '23 décembre 2026', de: '23. Dezember 2026', es: '23 de diciembre de 2026' }),
      value('payment_method', { en: 'Visa ending in 4242', fr: 'Visa se terminant par 4242', de: 'Visa mit den Endziffern 4242', es: 'Visa terminada en 4242' }, false),
      value('receipt_url', 'https://example.com/receipts/A-1042'),
    ],
    texts: {
      en: {
        subject: 'Your receipt for order {{value.order}}',
        preheader: '{{value.total}}, paid on {{value.paid_on}}',
        body: `# Thank you, we received your payment

:::callout
**Order:** {{value.order}}
**What you bought:** {{value.item}}
**Total:** {{value.total}}
**Paid on:** {{value.paid_on}}{% if value.payment_method %}
**Paid with:** {{value.payment_method}}{% endif %}
:::

[CTA: Download the invoice -> {{value.receipt_url}}]

Is something wrong with this payment? Reply to this message and give the order number.`,
      },
      fr: {
        subject: 'Votre reçu pour la commande {{value.order}}',
        preheader: '{{value.total}}, payé le {{value.paid_on}}',
        body: `# Merci, nous avons bien reçu votre paiement

:::callout
**Commande\u00a0:** {{value.order}}
**Achat\u00a0:** {{value.item}}
**Total\u00a0:** {{value.total}}
**Payé le\u00a0:** {{value.paid_on}}{% if value.payment_method %}
**Moyen de paiement\u00a0:** {{value.payment_method}}{% endif %}
:::

[CTA: Télécharger la facture -> {{value.receipt_url}}]

Ce paiement vous semble incorrect\u00a0? Répondez à ce message en indiquant le numéro de commande.`,
      },
      de: {
        subject: 'Ihr Beleg für die Bestellung {{value.order}}',
        preheader: '{{value.total}}, bezahlt am {{value.paid_on}}',
        body: `# Vielen Dank, wir haben Ihre Zahlung erhalten

:::callout
**Bestellung:** {{value.order}}
**Gekauft:** {{value.item}}
**Summe:** {{value.total}}
**Bezahlt am:** {{value.paid_on}}{% if value.payment_method %}
**Bezahlt mit:** {{value.payment_method}}{% endif %}
:::

[CTA: Rechnung herunterladen -> {{value.receipt_url}}]

Stimmt etwas mit dieser Zahlung nicht? Antworten Sie auf diese Nachricht und nennen Sie die Bestellnummer.`,
      },
      es: {
        subject: 'Su recibo del pedido {{value.order}}',
        preheader: '{{value.total}}, pagado el {{value.paid_on}}',
        body: `# Gracias, hemos recibido su pago

:::callout
**Pedido:** {{value.order}}
**Compra:** {{value.item}}
**Total:** {{value.total}}
**Pagado el:** {{value.paid_on}}{% if value.payment_method %}
**Medio de pago:** {{value.payment_method}}{% endif %}
:::

[CTA: Descargar la factura -> {{value.receipt_url}}]

¿Hay algún error en este pago? Responda a este mensaje e indique el número de pedido.`,
      },
    },
  },
  {
    id: 'security-alert',
    name: 'Security alert',
    description: 'Tells someone what happened on their account, and what to do if it was not them.',
    purpose: 'transactional',
    values: [
      value('event', { en: 'New sign-in', fr: 'Nouvelle connexion', de: 'Neue Anmeldung', es: 'Nuevo inicio de sesión' }),
      value('at', { en: 'December 23, 2026, 14:02 UTC', fr: '23 décembre 2026, 14 h 02 UTC', de: '23. Dezember 2026, 14:02 Uhr UTC', es: '23 de diciembre de 2026, 14:02 UTC' }),
      value('device', { en: 'Firefox on Windows', fr: 'Firefox sous Windows', de: 'Firefox unter Windows', es: 'Firefox en Windows' }, false),
      value('place', { en: 'Lisbon, Portugal', fr: 'Lisbonne, Portugal', de: 'Lissabon, Portugal', es: 'Lisboa, Portugal' }, false),
      value('secure_url', 'https://example.com/security'),
    ],
    texts: {
      en: {
        subject: '{{value.event}} on your account',
        preheader: 'If it was you, there is nothing to do',
        body: `# {{value.event}} on your account

:::callout
**When:** {{value.at}}{% if value.device %}
**Device:** {{value.device}}{% endif %}{% if value.place %}
**Near:** {{value.place}}{% endif %}
:::

**If it was you,** there is nothing to do.

**If it was not you,** secure your account now. You will choose a new password, and every other session will be signed out.

[CTA: Secure my account -> {{value.secure_url}}]

We never ask for your password by email.`,
      },
      fr: {
        subject: '{{value.event}} sur votre compte',
        preheader: 'Si c’était vous, vous n’avez rien à faire',
        body: `# {{value.event}} sur votre compte

:::callout
**Quand\u00a0:** {{value.at}}{% if value.device %}
**Appareil\u00a0:** {{value.device}}{% endif %}{% if value.place %}
**Près de\u00a0:** {{value.place}}{% endif %}
:::

**Si c’était vous,** vous n’avez rien à faire.

**Si ce n’était pas vous,** sécurisez votre compte maintenant. Vous choisirez un nouveau mot de passe, et toutes les autres sessions seront fermées.

[CTA: Sécuriser mon compte -> {{value.secure_url}}]

Nous ne demandons jamais votre mot de passe par e-mail.`,
      },
      de: {
        subject: '{{value.event}} in Ihrem Konto',
        preheader: 'Wenn Sie das waren, müssen Sie nichts tun',
        body: `# {{value.event}} in Ihrem Konto

:::callout
**Wann:** {{value.at}}{% if value.device %}
**Gerät:** {{value.device}}{% endif %}{% if value.place %}
**In der Nähe von:** {{value.place}}{% endif %}
:::

**Wenn Sie das waren,** müssen Sie nichts tun.

**Wenn Sie es nicht waren,** sichern Sie Ihr Konto jetzt. Sie wählen ein neues Passwort, und alle anderen Sitzungen werden beendet.

[CTA: Konto sichern -> {{value.secure_url}}]

Wir fragen Sie nie per E-Mail nach Ihrem Passwort.`,
      },
      es: {
        subject: '{{value.event}} en su cuenta',
        preheader: 'Si fue usted, no tiene que hacer nada',
        body: `# {{value.event}} en su cuenta

:::callout
**Cuándo:** {{value.at}}{% if value.device %}
**Dispositivo:** {{value.device}}{% endif %}{% if value.place %}
**Cerca de:** {{value.place}}{% endif %}
:::

**Si fue usted,** no tiene que hacer nada.

**Si no fue usted,** proteja su cuenta ahora. Elegirá una contraseña nueva y se cerrarán todas las demás sesiones.

[CTA: Proteger mi cuenta -> {{value.secure_url}}]

Nunca le pediremos su contraseña por correo.`,
      },
    },
  },
  {
    id: 'welcome',
    name: 'Welcome',
    description: 'The first message after someone creates an account: one thing to do, and where to ask.',
    purpose: 'transactional',
    values: [value('product', 'Harbour'), value('start_url', 'https://example.com/start')],
    texts: {
      en: {
        subject: 'Welcome to {{value.product}}',
        preheader: 'Your account is ready, and the first step takes two minutes',
        body: `# Welcome to {{value.product}}

Hello {{first_name | "there"}}, your account is ready.

Most people begin in the same way:

1. Create a first project. Its name can change later.
2. Add something you are working on now, not a test.
3. Invite one person to look at it with you.

[CTA: Create my first project -> {{value.start_url}}]

Stuck on something? Reply to this message. A person answers, usually the same day.`,
      },
      fr: {
        subject: 'Bienvenue chez {{value.product}}',
        preheader: 'Votre compte est prêt, et la première étape prend deux minutes',
        body: `# Bienvenue chez {{value.product}}

Bonjour {{first_name | "à vous"}}, votre compte est prêt.

La plupart des gens commencent de la même façon\u00a0:

1. Créez un premier projet. Son nom pourra changer.
2. Ajoutez-y ce sur quoi vous travaillez en ce moment, plutôt qu’un essai.
3. Invitez une personne à le regarder avec vous.

[CTA: Créer mon premier projet -> {{value.start_url}}]

Quelque chose vous bloque\u00a0? Répondez à ce message. Une personne vous répond, le plus souvent dans la journée.`,
      },
      de: {
        subject: 'Willkommen bei {{value.product}}',
        preheader: 'Ihr Konto ist bereit, der erste Schritt dauert zwei Minuten',
        body: `# Willkommen bei {{value.product}}

Guten Tag{% if first_name %} {{first_name}}{% endif %}, Ihr Konto ist bereit.

Die meisten beginnen so:

1. Legen Sie ein erstes Projekt an. Den Namen können Sie später ändern.
2. Fügen Sie etwas hinzu, woran Sie gerade arbeiten, keinen Test.
3. Laden Sie eine Person ein, es mit Ihnen anzusehen.

[CTA: Erstes Projekt anlegen -> {{value.start_url}}]

Kommen Sie nicht weiter? Antworten Sie auf diese Nachricht. Ein Mensch antwortet Ihnen, meist noch am selben Tag.`,
      },
      es: {
        subject: 'Le damos la bienvenida a {{value.product}}',
        preheader: 'Su cuenta está lista, y el primer paso lleva dos minutos',
        body: `# Le damos la bienvenida a {{value.product}}

Hola, {{first_name | "buenos días"}}: su cuenta está lista.

Casi todo el mundo empieza igual:

1. Cree un primer proyecto. Podrá cambiar su nombre más adelante.
2. Añada algo en lo que esté trabajando ahora, no una prueba.
3. Invite a una persona a verlo con usted.

[CTA: Crear mi primer proyecto -> {{value.start_url}}]

¿Necesita ayuda? Responda a este mensaje. Le contestará una persona, normalmente el mismo día.`,
      },
    },
  },
  {
    id: 'bug-fixed',
    name: 'Your bug is fixed',
    description: 'To the people a bug affected: what went wrong, that it is corrected, and since which version.',
    purpose: 'campaign',
    texts: {
      en: {
        subject: 'The problem you ran into is fixed',
        preheader: 'Update to version 1.5.1 and it is gone',
        body: `Hello {{first_name | "there"}},

The app closed on you when you opened a large file. That was our mistake, and it is corrected in **version 1.5.1**.

Your files were not affected.

[CTA: Get version 1.5.1 -> https://example.com/download]

If it happens again, reply to this message: it reaches the people who fixed it.

I am sorry for the time it cost you.

{{sender_name}}`,
      },
      fr: {
        subject: 'Le problème que vous avez rencontré est corrigé',
        preheader: 'Installez la version 1.5.1, et il disparaît',
        body: `Bonjour {{first_name | "à vous"}},

L’application s’est fermée quand vous avez ouvert un fichier volumineux. C’était une erreur de notre part, et elle est corrigée dans la **version 1.5.1**.

Vos fichiers n’ont pas été touchés.

[CTA: Obtenir la version 1.5.1 -> https://example.com/download]

Si cela se reproduit, répondez à ce message\u00a0: il parvient aux personnes qui ont corrigé le problème.

Avec toutes nos excuses pour le temps perdu,

{{sender_name}}`,
      },
      de: {
        subject: 'Das Problem, auf das Sie gestoßen sind, ist behoben',
        preheader: 'Mit Version 1.5.1 tritt es nicht mehr auf',
        body: `Guten Tag{% if first_name %} {{first_name}}{% endif %},

die App hat sich geschlossen, als Sie eine große Datei geöffnet haben. Das war unser Fehler. Er ist in **Version 1.5.1** behoben.

Ihre Dateien waren nicht betroffen.

[CTA: Version 1.5.1 laden -> https://example.com/download]

Falls es wieder vorkommt, antworten Sie auf diese Nachricht. Sie erreicht die Personen, die den Fehler behoben haben.

Es tut uns leid, dass Sie das Zeit gekostet hat.

{{sender_name}}`,
      },
      es: {
        subject: 'El problema que encontró está resuelto',
        preheader: 'Actualice a la versión 1.5.1 y desaparecerá',
        body: `Hola, {{first_name | "buenos días"}}:

La aplicación se cerró cuando abrió un archivo grande. Fue un error nuestro, y está corregido en la **versión 1.5.1**.

Sus archivos no se vieron afectados.

[CTA: Obtener la versión 1.5.1 -> https://example.com/download]

Si vuelve a ocurrir, responda a este mensaje: llega a las personas que lo han resuelto.

Sentimos el tiempo que le hizo perder.

{{sender_name}}`,
      },
    },
  },
];

type StarterLanguage = keyof Starter['texts'];
const LANGUAGES: readonly StarterLanguage[] = ['en', 'fr', 'de', 'es'];
const languageOf = (defaultLanguage: string): StarterLanguage => resolveLanguage(defaultLanguage, LANGUAGES, 'en') as StarterLanguage;

/** What a list of templates offers beside the templates there are. */
export const listStarters = (defaultLanguage: string) =>
  STARTERS.map(({ id, name, description, purpose }) => ({ id, name, description, purpose, writtenIn: languageOf(defaultLanguage) }));

/** A starter as the content of a new template, its edition being the one of the default language. */
export function starterNamed(id: string, defaultLanguage: string) {
  const starter = STARTERS.find((one) => one.id === id);
  if (!starter) throw apiError('validation_failed', `There is no starter named ${id}.`, [{ path: 'starter', code: 'unknown_starter', message: `Choose one of: ${STARTERS.map((one) => one.id).join(', ')}.` }]);
  const language = languageOf(defaultLanguage);
  const { subject, preheader, body } = starter.texts[language];
  const values = (starter.values ?? []).map(({ key, required, example }) => ({ key, type: 'string' as const, required, example: typeof example === 'string' ? example : example[language] }));
  const content: Content = { [defaultLanguage]: { format: 'blocks', subject, preheader, blocks: markdownToBlocks(sanitizeText(body)).blocks } };
  return { id: starter.id, name: starter.name, description: starter.description, purpose: starter.purpose, values, content };
}
