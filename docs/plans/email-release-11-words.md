# Release 11: the words to be read by a fluent person

Email Content and Newsletters, EM-455: words Inlet writes on public pages and in messages are read by a fluent person before release. These are the 27 that readers see for the first time with newsletters: 24 new ones, and
the 3 of a message that was written in Release 10 and that nothing sent before. The other words of the 18 languages, footers, confirmation, preferences and unsubscribe, came with Release 10, and were not read by a fluent person either.

**For whoever reads.** Go to your language: one table, a few minutes. For each line, ask whether a person who speaks it from birth would write so on the site of a serious company. Then: is it polite in the same way everywhere, with the same word for
"issue", "subscribe" and "email"? `{list}` is the name of a newsletter, such as Harbour Notes; `{sender}` the name of who writes. Neither can be declined, and the sentence has to stand with any name. There is no exclamation mark, on purpose.

**To correct**: `packages/shared/src/email/words/<language>.ts`, by the key of the line; then `npm run build:shared` and `npx vitest run test/unit/email-words.test.ts` in `apps/api`. The page is seen in its language at `/n/<newsletter>?language=<code>`, or in the settings of a newsletter.
When a language is read, write who read it and when in the table below.

A first reading was made on December 26, 2026 by the model that wrote this file, not by a fluent person. It corrected Italian (buttons in one form, "e-mail" written one way), Polish, Danish, Finnish, Turkish and Hindi (how a link is followed). What it doubted and left is said under the language.

| Language | Code | Read by | On |
| --- | --- | --- | --- |
| [French](#french) | `fr` | | |
| [Spanish](#spanish) | `es` | | |
| [German](#german) | `de` | | |
| [Italian](#italian) | `it` | | |
| [Portuguese (Brazil)](#portuguese-brazil) | `pt` | | |
| [Dutch](#dutch) | `nl` | | |
| [Polish](#polish) | `pl` | | |
| [Swedish](#swedish) | `sv` | | |
| [Danish](#danish) | `da` | | |
| [Norwegian (Bokmål)](#norwegian-bokmål) | `no` | | |
| [Finnish](#finnish) | `fi` | | |
| [Turkish](#turkish) | `tr` | | |
| [Japanese](#japanese) | `ja` | | |
| [Korean](#korean) | `ko` | | |
| [Chinese (simplified)](#chinese-simplified) | `zh` | | |
| [Arabic](#arabic) | `ar` | | |
| [Hindi](#hindi) | `hi` | | |

## Where each is shown

| Key | English | Where |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Title of the subscribe page, and of the cards in an issue |
| `subscribePage.email` | Email address | Label of the field |
| `subscribePage.firstName` | First name (optional) | Label of the field |
| `subscribePage.button` | Subscribe | Button of the form, of the cards and at the top of an issue |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Under the form. Kept as the proof of consent |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Beside a box that starts empty, also on the page that confirms. Kept as the proof |
| `subscribePage.readers` | Readers: {count} | On the subscribe page; `{count}` is a number |
| `subscribePage.latestIssues` | Latest issues | Heading above a list of issues |
| `subscribePage.thanksTitle` | Thank you. | Title after the form, on a list that asks nobody to confirm |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Under that title. It must not say whether the address is known |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Beside the field, when the address is not one |
| `subscribePage.leaveEmpty` | Leave this field empty | A hidden field against robots; seen only without the style of the page |
| `readerPage.readingTime` | Reading time: {time} | Under the title of an issue; `{time}` is "5 minutes" |
| `readerPage.corrected` | Corrected on {date} | Under the title; `{date}` is a whole date |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Above an issue that is not public, to a member of the team |
| `readerPage.otherLanguages` | Read this issue in another language | Name of the list of languages, read by a screen reader |
| `readerPage.cardText` | Receive the next issues by email. | In the cards of an issue, above the button |
| `readerPage.share` | Share this issue | Name of the share bar |
| `readerPage.copyLink` | Copy the link | Button |
| `readerPage.copied` | The link is copied. | After that button was pressed |
| `readerPage.byEmail` | By email | Button that shares the issue by email |
| `readerPage.moreIssues` | More issues | Heading at the end of an issue |
| `welcomeMessage.subject` | You are now subscribed to {list} | Subject of the welcome message |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Its text |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Subject of the message to somebody who fills the form and is subscribed already |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Its text |
| `alreadySubscribedMessage.button` | Manage my preferences | Its button, to the preferences |

## French

| Key | English | French |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | S’abonner à {list} |
| `subscribePage.email` | Email address | Adresse e-mail |
| `subscribePage.firstName` | First name (optional) | Prénom (facultatif) |
| `subscribePage.button` | Subscribe | S’abonner |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Vous recevrez {list}. Vous pouvez vous désabonner à tout moment. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | J’accepte que {sender} enregistre les e-mails que j’ouvre et les liens sur lesquels je clique. |
| `subscribePage.readers` | Readers: {count} | Lecteurs : {count} |
| `subscribePage.latestIssues` | Latest issues | Derniers numéros |
| `subscribePage.thanksTitle` | Thank you. | Merci. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Si cette adresse doit être confirmée, un message est en route. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Indiquez une adresse e-mail complète, par exemple ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Laissez ce champ vide |
| `readerPage.readingTime` | Reading time: {time} | Temps de lecture : {time} |
| `readerPage.corrected` | Corrected on {date} | Corrigé le {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Ceci est un aperçu. Seuls les membres de votre équipe peuvent l’ouvrir. |
| `readerPage.otherLanguages` | Read this issue in another language | Lire ce numéro dans une autre langue |
| `readerPage.cardText` | Receive the next issues by email. | Recevez les prochains numéros par e-mail. |
| `readerPage.share` | Share this issue | Partager ce numéro |
| `readerPage.copyLink` | Copy the link | Copier le lien |
| `readerPage.copied` | The link is copied. | Le lien est copié. |
| `readerPage.byEmail` | By email | Par e-mail |
| `readerPage.moreIssues` | More issues | Autres numéros |
| `welcomeMessage.subject` | You are now subscribed to {list} | Votre abonnement à {list} est actif |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Votre abonnement à {list} est enregistré. Ses messages arriveront désormais à cette adresse. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Vous êtes déjà abonné à {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Cette adresse a de nouveau été indiquée pour un abonnement à {list}. Vous êtes déjà abonné : vous n’avez rien à faire. |
| `alreadySubscribedMessage.button` | Manage my preferences | Gérer mes préférences |

## Spanish

| Key | English | Spanish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Suscribirse a {list} |
| `subscribePage.email` | Email address | Correo electrónico |
| `subscribePage.firstName` | First name (optional) | Nombre (opcional) |
| `subscribePage.button` | Subscribe | Suscribirse |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Recibirá {list}. Puede cancelar la suscripción en cualquier momento. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Acepto que {sender} registre qué correos abro y qué enlaces sigo. |
| `subscribePage.readers` | Readers: {count} | Lectores: {count} |
| `subscribePage.latestIssues` | Latest issues | Últimos números |
| `subscribePage.thanksTitle` | Thank you. | Gracias. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Si hace falta confirmar esta dirección, recibirá un mensaje en breve. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Indique una dirección de correo completa, como ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Deje este campo vacío |
| `readerPage.readingTime` | Reading time: {time} | Tiempo de lectura: {time} |
| `readerPage.corrected` | Corrected on {date} | Corregido el {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Esta es una vista previa. Solo los miembros de su equipo pueden abrirla. |
| `readerPage.otherLanguages` | Read this issue in another language | Leer este número en otro idioma |
| `readerPage.cardText` | Receive the next issues by email. | Reciba los próximos números por correo electrónico. |
| `readerPage.share` | Share this issue | Compartir este número |
| `readerPage.copyLink` | Copy the link | Copiar el enlace |
| `readerPage.copied` | The link is copied. | El enlace está copiado. |
| `readerPage.byEmail` | By email | Por correo electrónico |
| `readerPage.moreIssues` | More issues | Otros números |
| `welcomeMessage.subject` | You are now subscribed to {list} | Su suscripción a {list} está activa |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Su suscripción a {list} ha quedado registrada. A partir de ahora recibirá sus mensajes en esta dirección. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Ya está suscrito a {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Se ha vuelto a indicar esta dirección para suscribirse a {list}. Ya está suscrito, así que no tiene que hacer nada. |
| `alreadySubscribedMessage.button` | Manage my preferences | Gestionar mis preferencias |

## German

`readers` says "Abonnements" (subscriptions) and not "Leser", which would need two genders.

| Key | English | German |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | {list} abonnieren |
| `subscribePage.email` | Email address | E-Mail-Adresse |
| `subscribePage.firstName` | First name (optional) | Vorname (optional) |
| `subscribePage.button` | Subscribe | Abonnieren |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Sie erhalten {list}. Sie können sich jederzeit abmelden. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Ich bin einverstanden, dass {sender} erfasst, welche E-Mails ich öffne und welchen Links ich folge. |
| `subscribePage.readers` | Readers: {count} | Abonnements: {count} |
| `subscribePage.latestIssues` | Latest issues | Neueste Ausgaben |
| `subscribePage.thanksTitle` | Thank you. | Vielen Dank. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Falls diese Adresse bestätigt werden muss, ist eine Nachricht unterwegs. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Geben Sie eine vollständige E-Mail-Adresse ein, zum Beispiel ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Lassen Sie dieses Feld leer |
| `readerPage.readingTime` | Reading time: {time} | Lesezeit: {time} |
| `readerPage.corrected` | Corrected on {date} | Korrigiert am {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Dies ist eine Vorschau. Nur Mitglieder Ihres Teams können sie öffnen. |
| `readerPage.otherLanguages` | Read this issue in another language | Diese Ausgabe in einer anderen Sprache lesen |
| `readerPage.cardText` | Receive the next issues by email. | Erhalten Sie die nächsten Ausgaben per E-Mail. |
| `readerPage.share` | Share this issue | Diese Ausgabe teilen |
| `readerPage.copyLink` | Copy the link | Link kopieren |
| `readerPage.copied` | The link is copied. | Der Link ist kopiert. |
| `readerPage.byEmail` | By email | Per E-Mail |
| `readerPage.moreIssues` | More issues | Weitere Ausgaben |
| `welcomeMessage.subject` | You are now subscribed to {list} | Ihr Abonnement von {list} ist aktiv |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Ihr Abonnement von {list} ist eingerichtet. Ab jetzt erhalten Sie die Nachrichten an diese Adresse. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Sie haben {list} bereits abonniert |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Diese Adresse wurde erneut für {list} angemeldet. Sie haben {list} bereits abonniert und müssen nichts tun. |
| `alreadySubscribedMessage.button` | Manage my preferences | Einstellungen verwalten |

## Italian

`alreadySubscribedMessage` and the footer say "iscritto", in the masculine, as Italian forms do.

| Key | English | Italian |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Iscrizione a {list} |
| `subscribePage.email` | Email address | Indirizzo e-mail |
| `subscribePage.firstName` | First name (optional) | Nome (facoltativo) |
| `subscribePage.button` | Subscribe | Iscrivimi |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Riceverà {list}. Può annullare l’iscrizione in qualsiasi momento. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Accetto che {sender} registri quali e-mail apro e quali link seguo. |
| `subscribePage.readers` | Readers: {count} | Lettori: {count} |
| `subscribePage.latestIssues` | Latest issues | Ultimi numeri |
| `subscribePage.thanksTitle` | Thank you. | Grazie. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Se questo indirizzo va confermato, un messaggio è in arrivo. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Indichi un indirizzo e-mail completo, per esempio ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Lasci vuoto questo campo |
| `readerPage.readingTime` | Reading time: {time} | Tempo di lettura: {time} |
| `readerPage.corrected` | Corrected on {date} | Data della correzione: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Questa è un’anteprima. Solo i membri del suo team possono aprirla. |
| `readerPage.otherLanguages` | Read this issue in another language | Leggi questo numero in un’altra lingua |
| `readerPage.cardText` | Receive the next issues by email. | Riceva i prossimi numeri per e-mail. |
| `readerPage.share` | Share this issue | Condividi questo numero |
| `readerPage.copyLink` | Copy the link | Copia il link |
| `readerPage.copied` | The link is copied. | Il link è copiato. |
| `readerPage.byEmail` | By email | Per e-mail |
| `readerPage.moreIssues` | More issues | Altri numeri |
| `welcomeMessage.subject` | You are now subscribed to {list} | La sua iscrizione a {list} è attiva |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | La sua iscrizione a {list} è stata registrata. Da ora in poi riceverà i messaggi a questo indirizzo. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | È già iscritto a {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Questo indirizzo è stato indicato di nuovo per l’iscrizione a {list}. È già iscritto, quindi non deve fare nulla. |
| `alreadySubscribedMessage.button` | Manage my preferences | Gestisci le mie preferenze |

## Portuguese (Brazil)

Written for Brazil. A reader from Portugal would expect "a sua inscrição" and "partilhar".

| Key | English | Portuguese (Brazil) |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Inscreva-se em {list} |
| `subscribePage.email` | Email address | Endereço de e-mail |
| `subscribePage.firstName` | First name (optional) | Nome (opcional) |
| `subscribePage.button` | Subscribe | Inscrever-se |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Você receberá {list}. É possível cancelar a inscrição a qualquer momento. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Concordo que {sender} registre quais e-mails abro e quais links sigo. |
| `subscribePage.readers` | Readers: {count} | Leitores: {count} |
| `subscribePage.latestIssues` | Latest issues | Últimas edições |
| `subscribePage.thanksTitle` | Thank you. | Agradecemos. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Se este endereço precisar de confirmação, uma mensagem está a caminho. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Informe um endereço de e-mail completo, como ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Deixe este campo vazio |
| `readerPage.readingTime` | Reading time: {time} | Tempo de leitura: {time} |
| `readerPage.corrected` | Corrected on {date} | Corrigido em {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Esta é uma prévia. Só os membros da sua equipe podem abri-la. |
| `readerPage.otherLanguages` | Read this issue in another language | Ler esta edição em outro idioma |
| `readerPage.cardText` | Receive the next issues by email. | Receba as próximas edições por e-mail. |
| `readerPage.share` | Share this issue | Compartilhar esta edição |
| `readerPage.copyLink` | Copy the link | Copiar o link |
| `readerPage.copied` | The link is copied. | O link está copiado. |
| `readerPage.byEmail` | By email | Por e-mail |
| `readerPage.moreIssues` | More issues | Outras edições |
| `welcomeMessage.subject` | You are now subscribed to {list} | Sua inscrição em {list} está ativa |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Sua inscrição em {list} foi registrada. A partir de agora, as mensagens chegarão a este endereço. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Você já está inscrito em {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Este endereço foi informado novamente para inscrição em {list}. Você já está inscrito e não precisa fazer nada. |
| `alreadySubscribedMessage.button` | Manage my preferences | Gerenciar minhas preferências |

## Dutch

| Key | English | Dutch |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Aanmelden voor {list} |
| `subscribePage.email` | Email address | E-mailadres |
| `subscribePage.firstName` | First name (optional) | Voornaam (optioneel) |
| `subscribePage.button` | Subscribe | Aanmelden |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | U ontvangt {list}. U kunt zich op elk moment afmelden. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Ik ga ermee akkoord dat {sender} vastlegt welke e-mails ik open en welke links ik volg. |
| `subscribePage.readers` | Readers: {count} | Lezers: {count} |
| `subscribePage.latestIssues` | Latest issues | Nieuwste edities |
| `subscribePage.thanksTitle` | Thank you. | Bedankt. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Als dit adres bevestigd moet worden, is er een bericht onderweg. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Geef een volledig e-mailadres op, zoals ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Laat dit veld leeg |
| `readerPage.readingTime` | Reading time: {time} | Leestijd: {time} |
| `readerPage.corrected` | Corrected on {date} | Gecorrigeerd op {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Dit is een voorbeeld. Alleen leden van uw team kunnen het openen. |
| `readerPage.otherLanguages` | Read this issue in another language | Deze editie in een andere taal lezen |
| `readerPage.cardText` | Receive the next issues by email. | Ontvang de volgende edities per e-mail. |
| `readerPage.share` | Share this issue | Deze editie delen |
| `readerPage.copyLink` | Copy the link | Link kopiëren |
| `readerPage.copied` | The link is copied. | De link is gekopieerd. |
| `readerPage.byEmail` | By email | Per e-mail |
| `readerPage.moreIssues` | More issues | Meer edities |
| `welcomeMessage.subject` | You are now subscribed to {list} | Uw aanmelding voor {list} is actief |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Uw aanmelding voor {list} is verwerkt. Vanaf nu ontvangt u de berichten op dit adres. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | U bent al aangemeld voor {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Dit adres is opnieuw opgegeven voor {list}. U bent al aangemeld en hoeft niets te doen. |
| `alreadySubscribedMessage.button` | Manage my preferences | Mijn voorkeuren beheren |

## Polish

`{list}` is not declined in "Subskrypcja {list}". Is it still read well?

| Key | English | Polish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Subskrypcja: {list} |
| `subscribePage.email` | Email address | Adres e-mail |
| `subscribePage.firstName` | First name (optional) | Imię (opcjonalnie) |
| `subscribePage.button` | Subscribe | Subskrybuj |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Będą Państwo otrzymywać: {list}. Subskrypcję można anulować w każdej chwili. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Zgadzam się, aby nadawca ({sender}) zapisywał, które e-maile otwieram i w które linki klikam. |
| `subscribePage.readers` | Readers: {count} | Liczba czytelników: {count} |
| `subscribePage.latestIssues` | Latest issues | Najnowsze wydania |
| `subscribePage.thanksTitle` | Thank you. | Dziękujemy. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Jeśli ten adres wymaga potwierdzenia, wiadomość jest już w drodze. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Prosimy podać pełny adres e-mail, na przykład ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Prosimy zostawić to pole puste |
| `readerPage.readingTime` | Reading time: {time} | Czas czytania: {time} |
| `readerPage.corrected` | Corrected on {date} | Data poprawki: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | To jest podgląd. Mogą go otworzyć tylko członkowie Państwa zespołu. |
| `readerPage.otherLanguages` | Read this issue in another language | Przeczytaj to wydanie w innym języku |
| `readerPage.cardText` | Receive the next issues by email. | Kolejne wydania możemy przesyłać Państwu e-mailem. |
| `readerPage.share` | Share this issue | Udostępnij to wydanie |
| `readerPage.copyLink` | Copy the link | Kopiuj link |
| `readerPage.copied` | The link is copied. | Link jest skopiowany. |
| `readerPage.byEmail` | By email | E-mailem |
| `readerPage.moreIssues` | More issues | Inne wydania |
| `welcomeMessage.subject` | You are now subscribed to {list} | Subskrypcja {list} jest aktywna |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Subskrypcja {list} została zapisana. Od teraz wiadomości będą przychodzić na ten adres. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Subskrypcja {list} jest już aktywna |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Ten adres podano ponownie, aby zasubskrybować: {list}. Subskrypcja jest już aktywna i nie trzeba nic robić. |
| `alreadySubscribedMessage.button` | Manage my preferences | Zarządzaj ustawieniami |

## Swedish

| Key | English | Swedish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Prenumerera på {list} |
| `subscribePage.email` | Email address | E-postadress |
| `subscribePage.firstName` | First name (optional) | Förnamn (valfritt) |
| `subscribePage.button` | Subscribe | Prenumerera |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Du kommer att få {list}. Du kan avsluta prenumerationen när som helst. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Jag godkänner att {sender} registrerar vilka mejl jag öppnar och vilka länkar jag följer. |
| `subscribePage.readers` | Readers: {count} | Läsare: {count} |
| `subscribePage.latestIssues` | Latest issues | Senaste numren |
| `subscribePage.thanksTitle` | Thank you. | Tack. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Om adressen behöver bekräftas är ett mejl på väg. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Ange en fullständig e-postadress, till exempel ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Lämna det här fältet tomt |
| `readerPage.readingTime` | Reading time: {time} | Lästid: {time} |
| `readerPage.corrected` | Corrected on {date} | Rättat den {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Det här är en förhandsvisning. Bara medlemmar i ditt team kan öppna den. |
| `readerPage.otherLanguages` | Read this issue in another language | Läs det här numret på ett annat språk |
| `readerPage.cardText` | Receive the next issues by email. | Få de kommande numren via e-post. |
| `readerPage.share` | Share this issue | Dela det här numret |
| `readerPage.copyLink` | Copy the link | Kopiera länken |
| `readerPage.copied` | The link is copied. | Länken är kopierad. |
| `readerPage.byEmail` | By email | Via e-post |
| `readerPage.moreIssues` | More issues | Fler nummer |
| `welcomeMessage.subject` | You are now subscribed to {list} | Din prenumeration på {list} är aktiv |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Din prenumeration på {list} är registrerad. Från och med nu kommer meddelandena till den här adressen. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Du prenumererar redan på {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Den här adressen har angetts igen för en prenumeration på {list}. Du prenumererar redan och behöver inte göra något. |
| `alreadySubscribedMessage.button` | Manage my preferences | Hantera mina inställningar |

## Danish

| Key | English | Danish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Abonnér på {list} |
| `subscribePage.email` | Email address | E-mailadresse |
| `subscribePage.firstName` | First name (optional) | Fornavn (valgfrit) |
| `subscribePage.button` | Subscribe | Abonnér |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Du vil modtage {list}. Du kan afmelde dig når som helst. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Jeg accepterer, at {sender} registrerer, hvilke e-mails jeg åbner, og hvilke links jeg følger. |
| `subscribePage.readers` | Readers: {count} | Læsere: {count} |
| `subscribePage.latestIssues` | Latest issues | Seneste udgaver |
| `subscribePage.thanksTitle` | Thank you. | Tak. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Hvis adressen skal bekræftes, er en besked på vej. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Angiv en fuldstændig e-mailadresse, for eksempel ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Lad dette felt være tomt |
| `readerPage.readingTime` | Reading time: {time} | Læsetid: {time} |
| `readerPage.corrected` | Corrected on {date} | Rettet den {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Dette er en forhåndsvisning. Kun medlemmer af dit team kan åbne den. |
| `readerPage.otherLanguages` | Read this issue in another language | Læs denne udgave på et andet sprog |
| `readerPage.cardText` | Receive the next issues by email. | Få de næste udgaver på e-mail. |
| `readerPage.share` | Share this issue | Del denne udgave |
| `readerPage.copyLink` | Copy the link | Kopiér linket |
| `readerPage.copied` | The link is copied. | Linket er kopieret. |
| `readerPage.byEmail` | By email | Via e-mail |
| `readerPage.moreIssues` | More issues | Flere udgaver |
| `welcomeMessage.subject` | You are now subscribed to {list} | Dit abonnement på {list} er aktivt |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Dit abonnement på {list} er registreret. Fra nu af kommer beskederne til denne adresse. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Du abonnerer allerede på {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Denne adresse er angivet igen for at abonnere på {list}. Du abonnerer allerede og skal ikke gøre noget. |
| `alreadySubscribedMessage.button` | Manage my preferences | Administrer mine indstillinger |

## Norwegian (Bokmål)

Bokmål. There is no Nynorsk.

| Key | English | Norwegian (Bokmål) |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Abonner på {list} |
| `subscribePage.email` | Email address | E-postadresse |
| `subscribePage.firstName` | First name (optional) | Fornavn (valgfritt) |
| `subscribePage.button` | Subscribe | Abonner |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Du kommer til å motta {list}. Du kan avslutte abonnementet når som helst. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Jeg godtar at {sender} registrerer hvilke e-poster jeg åpner, og hvilke lenker jeg følger. |
| `subscribePage.readers` | Readers: {count} | Lesere: {count} |
| `subscribePage.latestIssues` | Latest issues | Siste utgaver |
| `subscribePage.thanksTitle` | Thank you. | Takk. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Hvis adressen må bekreftes, er en melding på vei. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Oppgi en fullstendig e-postadresse, for eksempel ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | La dette feltet stå tomt |
| `readerPage.readingTime` | Reading time: {time} | Lesetid: {time} |
| `readerPage.corrected` | Corrected on {date} | Rettet {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Dette er en forhåndsvisning. Bare medlemmer av teamet ditt kan åpne den. |
| `readerPage.otherLanguages` | Read this issue in another language | Les denne utgaven på et annet språk |
| `readerPage.cardText` | Receive the next issues by email. | Få de neste utgavene på e-post. |
| `readerPage.share` | Share this issue | Del denne utgaven |
| `readerPage.copyLink` | Copy the link | Kopier lenken |
| `readerPage.copied` | The link is copied. | Lenken er kopiert. |
| `readerPage.byEmail` | By email | Via e-post |
| `readerPage.moreIssues` | More issues | Flere utgaver |
| `welcomeMessage.subject` | You are now subscribed to {list} | Abonnementet ditt på {list} er aktivt |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Abonnementet ditt på {list} er registrert. Fra nå av kommer meldingene til denne adressen. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Du abonnerer allerede på {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Denne adressen er oppgitt på nytt for å abonnere på {list}. Du abonnerer allerede og trenger ikke å gjøre noe. |
| `alreadySubscribedMessage.button` | Manage my preferences | Administrer innstillingene mine |

## Finnish

`headline` puts the name of the newsletter after the verb without a case, as it has to.

| Key | English | Finnish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | Tilaa {list} |
| `subscribePage.email` | Email address | Sähköpostiosoite |
| `subscribePage.firstName` | First name (optional) | Etunimi (valinnainen) |
| `subscribePage.button` | Subscribe | Tilaa |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | Saat listan {list} viestit. Voit peruuttaa tilauksen milloin tahansa. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Hyväksyn, että {sender} tallentaa, mitä sähköposteja avaan ja mitä linkkejä napsautan. |
| `subscribePage.readers` | Readers: {count} | Lukijoita: {count} |
| `subscribePage.latestIssues` | Latest issues | Uusimmat numerot |
| `subscribePage.thanksTitle` | Thank you. | Kiitos. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Jos osoite on vahvistettava, viesti on jo matkalla. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Anna täydellinen sähköpostiosoite, esimerkiksi ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Jätä tämä kenttä tyhjäksi |
| `readerPage.readingTime` | Reading time: {time} | Lukuaika: {time} |
| `readerPage.corrected` | Corrected on {date} | Korjattu: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Tämä on esikatselu. Vain tiimisi jäsenet voivat avata sen. |
| `readerPage.otherLanguages` | Read this issue in another language | Lue tämä numero toisella kielellä |
| `readerPage.cardText` | Receive the next issues by email. | Saat seuraavat numerot sähköpostiisi. |
| `readerPage.share` | Share this issue | Jaa tämä numero |
| `readerPage.copyLink` | Copy the link | Kopioi linkki |
| `readerPage.copied` | The link is copied. | Linkki on kopioitu. |
| `readerPage.byEmail` | By email | Sähköpostitse |
| `readerPage.moreIssues` | More issues | Lisää numeroita |
| `welcomeMessage.subject` | You are now subscribed to {list} | Tilauksesi listalle {list} on voimassa |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | Tilauksesi listalle {list} on tallennettu. Viestit saapuvat tästä lähtien tähän osoitteeseen. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | Olet jo tilannut listan {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Tämä osoite annettiin uudelleen listan {list} tilaamista varten. Olet jo tilaaja, joten sinun ei tarvitse tehdä mitään. |
| `alreadySubscribedMessage.button` | Manage my preferences | Hallitse asetuksiani |

## Turkish

| Key | English | Turkish |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | {list} listesine abone olun |
| `subscribePage.email` | Email address | E-posta adresi |
| `subscribePage.firstName` | First name (optional) | Ad (isteğe bağlı) |
| `subscribePage.button` | Subscribe | Abone ol |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | {list} e-postalarını alacaksınız. İstediğiniz zaman abonelikten çıkabilirsiniz. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | Hangi e-postaları açtığımın ve hangi bağlantılara tıkladığımın {sender} tarafından kaydedilmesini kabul ediyorum. |
| `subscribePage.readers` | Readers: {count} | Okur sayısı: {count} |
| `subscribePage.latestIssues` | Latest issues | Son sayılar |
| `subscribePage.thanksTitle` | Thank you. | Teşekkürler. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | Bu adresin onaylanması gerekiyorsa bir ileti yolda. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | Eksiksiz bir e-posta adresi girin, örneğin ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | Bu alanı boş bırakın |
| `readerPage.readingTime` | Reading time: {time} | Okuma süresi: {time} |
| `readerPage.corrected` | Corrected on {date} | Düzeltme tarihi: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | Bu bir ön izlemedir. Yalnızca ekibinizin üyeleri açabilir. |
| `readerPage.otherLanguages` | Read this issue in another language | Bu sayıyı başka bir dilde okuyun |
| `readerPage.cardText` | Receive the next issues by email. | Sonraki sayıları e-postayla alın. |
| `readerPage.share` | Share this issue | Bu sayıyı paylaşın |
| `readerPage.copyLink` | Copy the link | Bağlantıyı kopyala |
| `readerPage.copied` | The link is copied. | Bağlantı kopyalandı. |
| `readerPage.byEmail` | By email | E-postayla |
| `readerPage.moreIssues` | More issues | Diğer sayılar |
| `welcomeMessage.subject` | You are now subscribed to {list} | {list} aboneliğiniz başladı |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | {list} aboneliğiniz kaydedildi. Bundan sonra iletiler bu adrese gelecek. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | {list} listesine zaten abonesiniz |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | Bu adres, {list} aboneliği için yeniden girildi. Zaten abonesiniz, bir şey yapmanız gerekmez. |
| `alreadySubscribedMessage.button` | Manage my preferences | Tercihlerimi yönet |

## Japanese

`readingTime` says "読了時間"; "読了目安" is common too.

| Key | English | Japanese |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | {list}に登録する |
| `subscribePage.email` | Email address | メールアドレス |
| `subscribePage.firstName` | First name (optional) | 名（任意） |
| `subscribePage.button` | Subscribe | 登録する |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | {list}をお届けします。配信はいつでも停止できます。 |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | 開いたメールとクリックしたリンクを{sender}が記録することに同意します。 |
| `subscribePage.readers` | Readers: {count} | 読者数：{count} |
| `subscribePage.latestIssues` | Latest issues | 最近の号 |
| `subscribePage.thanksTitle` | Thank you. | ありがとうございます。 |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | このアドレスの確認が必要な場合は、確認のメールをお送りします。 |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | メールアドレスを正しく入力してください（例：ada@example.com）。 |
| `subscribePage.leaveEmpty` | Leave this field empty | この欄は空欄のままにしてください |
| `readerPage.readingTime` | Reading time: {time} | 読了時間：{time} |
| `readerPage.corrected` | Corrected on {date} | {date}に訂正 |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | これはプレビューです。開けるのはチームのメンバーだけです。 |
| `readerPage.otherLanguages` | Read this issue in another language | この号を別の言語で読む |
| `readerPage.cardText` | Receive the next issues by email. | 次の号からメールでお届けします。 |
| `readerPage.share` | Share this issue | この号を共有する |
| `readerPage.copyLink` | Copy the link | リンクをコピー |
| `readerPage.copied` | The link is copied. | リンクをコピーしました。 |
| `readerPage.byEmail` | By email | メールで送る |
| `readerPage.moreIssues` | More issues | ほかの号 |
| `welcomeMessage.subject` | You are now subscribed to {list} | {list}への登録が完了しました |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | {list}への登録を受け付けました。今後のお知らせはこのアドレスにお届けします。 |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | {list}にはすでに登録されています |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | このアドレスで{list}への登録が再度申し込まれました。すでに登録済みのため、お手続きは不要です。 |
| `alreadySubscribedMessage.button` | Manage my preferences | 配信設定を変更する |

## Korean

| Key | English | Korean |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | {list} 구독하기 |
| `subscribePage.email` | Email address | 이메일 주소 |
| `subscribePage.firstName` | First name (optional) | 이름(선택 사항) |
| `subscribePage.button` | Subscribe | 구독하기 |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | {list} 이메일을 보내 드립니다. 언제든지 구독을 취소하실 수 있습니다. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | 제가 여는 이메일과 누르는 링크를 {sender}에서 기록하는 데 동의합니다. |
| `subscribePage.readers` | Readers: {count} | 구독자 수: {count} |
| `subscribePage.latestIssues` | Latest issues | 최근 호 |
| `subscribePage.thanksTitle` | Thank you. | 감사합니다. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | 이 주소를 확인해야 하는 경우 확인 이메일을 보내 드립니다. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | 이메일 주소 전체를 입력해 주세요. 예: ada@example.com |
| `subscribePage.leaveEmpty` | Leave this field empty | 이 칸은 비워 두세요 |
| `readerPage.readingTime` | Reading time: {time} | 읽는 시간: {time} |
| `readerPage.corrected` | Corrected on {date} | 수정일: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | 미리보기입니다. 팀 구성원만 열 수 있습니다. |
| `readerPage.otherLanguages` | Read this issue in another language | 이 호를 다른 언어로 읽기 |
| `readerPage.cardText` | Receive the next issues by email. | 다음 호부터 이메일로 받아 보세요. |
| `readerPage.share` | Share this issue | 이 호 공유하기 |
| `readerPage.copyLink` | Copy the link | 링크 복사 |
| `readerPage.copied` | The link is copied. | 링크가 복사되었습니다. |
| `readerPage.byEmail` | By email | 이메일로 보내기 |
| `readerPage.moreIssues` | More issues | 다른 호 |
| `welcomeMessage.subject` | You are now subscribed to {list} | {list} 구독이 시작되었습니다 |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | {list} 구독이 등록되었습니다. 앞으로 메시지가 이 주소로 발송됩니다. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | 이미 {list} 구독 중입니다 |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | 이 주소로 {list} 구독 신청이 다시 접수되었습니다. 이미 구독 중이므로 따로 하실 일은 없습니다. |
| `alreadySubscribedMessage.button` | Manage my preferences | 설정 관리 |

## Chinese (simplified)

| Key | English | Chinese (simplified) |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | 订阅{list} |
| `subscribePage.email` | Email address | 邮箱地址 |
| `subscribePage.firstName` | First name (optional) | 名字（选填） |
| `subscribePage.button` | Subscribe | 订阅 |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | 您将收到{list}，可随时退订。 |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | 我同意{sender}记录我打开了哪些邮件、点击了哪些链接。 |
| `subscribePage.readers` | Readers: {count} | 读者人数：{count} |
| `subscribePage.latestIssues` | Latest issues | 最近几期 |
| `subscribePage.thanksTitle` | Thank you. | 谢谢。 |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | 如果此地址需要确认，您很快会收到一封邮件。 |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | 请输入完整的邮箱地址，例如 ada@example.com。 |
| `subscribePage.leaveEmpty` | Leave this field empty | 请将此栏留空 |
| `readerPage.readingTime` | Reading time: {time} | 阅读时间：{time} |
| `readerPage.corrected` | Corrected on {date} | 更正于{date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | 这是预览，只有您团队的成员可以打开。 |
| `readerPage.otherLanguages` | Read this issue in another language | 用其他语言阅读本期 |
| `readerPage.cardText` | Receive the next issues by email. | 通过邮件接收后续各期。 |
| `readerPage.share` | Share this issue | 分享本期 |
| `readerPage.copyLink` | Copy the link | 复制链接 |
| `readerPage.copied` | The link is copied. | 链接已复制。 |
| `readerPage.byEmail` | By email | 通过邮件分享 |
| `readerPage.moreIssues` | More issues | 其他各期 |
| `welcomeMessage.subject` | You are now subscribed to {list} | 您已成功订阅{list} |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | 您对{list}的订阅已登记。今后的邮件将发送到此地址。 |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | 您已订阅{list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | 有人再次使用此地址订阅{list}。您已经订阅，无需进行任何操作。 |
| `alreadySubscribedMessage.button` | Manage my preferences | 管理我的偏好 |

## Arabic

`trackingConsent` says "الروابط التي أتبعها", the links I follow; "أنقر عليها", I click, may be more usual.

| Key | English | Arabic |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | الاشتراك في {list} |
| `subscribePage.email` | Email address | عنوان البريد الإلكتروني |
| `subscribePage.firstName` | First name (optional) | الاسم الأول (اختياري) |
| `subscribePage.button` | Subscribe | اشتراك |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | ستصلك رسائل {list}، ويمكنك إلغاء الاشتراك في أي وقت. |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | أوافق على أن يسجل {sender} الرسائل التي أفتحها والروابط التي أتبعها. |
| `subscribePage.readers` | Readers: {count} | عدد القراء: {count} |
| `subscribePage.latestIssues` | Latest issues | أحدث الأعداد |
| `subscribePage.thanksTitle` | Thank you. | شكرًا لك. |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | إذا كان هذا العنوان يحتاج إلى تأكيد، فستصل إليه رسالة قريبًا. |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | يُرجى إدخال عنوان بريد إلكتروني كامل، مثل ada@example.com. |
| `subscribePage.leaveEmpty` | Leave this field empty | يُرجى ترك هذا الحقل فارغًا |
| `readerPage.readingTime` | Reading time: {time} | مدة القراءة: {time} |
| `readerPage.corrected` | Corrected on {date} | تاريخ التصحيح: {date} |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | هذه معاينة. لا يمكن فتحها إلا لأعضاء فريقك. |
| `readerPage.otherLanguages` | Read this issue in another language | قراءة هذا العدد بلغة أخرى |
| `readerPage.cardText` | Receive the next issues by email. | تصلك الأعداد القادمة عبر البريد الإلكتروني. |
| `readerPage.share` | Share this issue | مشاركة هذا العدد |
| `readerPage.copyLink` | Copy the link | نسخ الرابط |
| `readerPage.copied` | The link is copied. | تم نسخ الرابط. |
| `readerPage.byEmail` | By email | عبر البريد الإلكتروني |
| `readerPage.moreIssues` | More issues | أعداد أخرى |
| `welcomeMessage.subject` | You are now subscribed to {list} | اشتراكك في {list} مُفعّل |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | تم تسجيل اشتراكك في {list}. ستصل الرسائل إلى هذا العنوان من الآن فصاعدًا. |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | أنت مشترك بالفعل في {list} |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | أُدخل هذا العنوان مرة أخرى للاشتراك في {list}. أنت مشترك بالفعل، ولا يلزمك فعل أي شيء. |
| `alreadySubscribedMessage.button` | Manage my preferences | إدارة تفضيلاتي |

## Hindi

| Key | English | Hindi |
| --- | --- | --- |
| `subscribePage.headline` | Subscribe to {list} | {list} की सदस्यता लें |
| `subscribePage.email` | Email address | ईमेल पता |
| `subscribePage.firstName` | First name (optional) | पहला नाम (वैकल्पिक) |
| `subscribePage.button` | Subscribe | सदस्यता लें |
| `subscribePage.consent` | You will receive {list}. You can unsubscribe at any time. | आपको {list} के ईमेल मिलेंगे। आप कभी भी सदस्यता रद्द कर सकते हैं। |
| `subscribePage.trackingConsent` | I agree that {sender} records which emails I open and which links I follow. | मुझे स्वीकार है कि {sender} मेरे द्वारा खोले गए ईमेल और क्लिक किए गए लिंक का रिकॉर्ड रखे। |
| `subscribePage.readers` | Readers: {count} | पाठक: {count} |
| `subscribePage.latestIssues` | Latest issues | ताज़ा अंक |
| `subscribePage.thanksTitle` | Thank you. | धन्यवाद। |
| `subscribePage.thanksBody` | If this address needs to confirm, a message is on its way. | यदि इस पते की पुष्टि ज़रूरी है, तो उस पर जल्द ही एक संदेश पहुँचेगा। |
| `subscribePage.invalidAddress` | Give a complete email address, such as ada@example.com. | पूरा ईमेल पता लिखें, जैसे ada@example.com। |
| `subscribePage.leaveEmpty` | Leave this field empty | इस फ़ील्ड को खाली छोड़ दें |
| `readerPage.readingTime` | Reading time: {time} | पढ़ने का समय: {time} |
| `readerPage.corrected` | Corrected on {date} | {date} को सुधारा गया |
| `readerPage.preview` | This is a preview. Only members of your team can open it. | यह एक पूर्वावलोकन है। इसे केवल आपकी टीम के सदस्य खोल सकते हैं। |
| `readerPage.otherLanguages` | Read this issue in another language | यह अंक किसी दूसरी भाषा में पढ़ें |
| `readerPage.cardText` | Receive the next issues by email. | अगले अंक ईमेल से पाएँ। |
| `readerPage.share` | Share this issue | यह अंक साझा करें |
| `readerPage.copyLink` | Copy the link | लिंक कॉपी करें |
| `readerPage.copied` | The link is copied. | लिंक कॉपी हो गया है। |
| `readerPage.byEmail` | By email | ईमेल से |
| `readerPage.moreIssues` | More issues | और अंक |
| `welcomeMessage.subject` | You are now subscribed to {list} | {list} की आपकी सदस्यता सक्रिय है |
| `welcomeMessage.body` | Your subscription to {list} is confirmed. From now on, its messages come to this address. | {list} की आपकी सदस्यता दर्ज कर ली गई है। अब से इसके संदेश इसी पते पर आएँगे। |
| `alreadySubscribedMessage.subject` | You are already subscribed to {list} | आप पहले से {list} के सदस्य हैं |
| `alreadySubscribedMessage.body` | This address was given again to subscribe to {list}. You are already subscribed, so there is nothing to do. | इस पते से {list} की सदस्यता के लिए फिर से अनुरोध किया गया है। आप पहले से सदस्य हैं, इसलिए आपको कुछ करने की आवश्यकता नहीं है। |
| `alreadySubscribedMessage.button` | Manage my preferences | मेरी प्राथमिकताएँ प्रबंधित करें |
