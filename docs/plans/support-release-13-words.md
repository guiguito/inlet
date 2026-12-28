# Release 13: the words to be read by a fluent person

Email Content and Newsletters, EM-455: words Inlet writes to people are read by a fluent person before release. These are the two of Customer Support (SU-066), in the emails about a conversation that began in an application. They are in `supportMessage` of `packages/shared/src/email/words/<language>.ts`.

**For whoever reads.** `{sender}` is the public name of a team, such as Harbour, and cannot be declined: the sentence has to stand with any name. The first is the whole subject of an email. The second is its first line, above what somebody of the team wrote; it says that the answer will be shown in the conversation, and asks whoever did not write to the team not to answer, because somebody else typed their address. There is no exclamation mark, on purpose. How to correct, and what to ask of each line, is in [the list of Release 11](email-release-11-words.md).

They were written on December 28, 2026 by a model, and no fluent person has read them. Turkish, Finnish and Korean go around the ending that the name would take: look there first.

In English: “Your message to {sender}” and “This is an answer to your message to {sender}. What you write back is shown in that conversation. If you did not write to {sender}, please do not answer: somebody else gave this address.”

| Language | Code | Subject | First line | Read by, on |
| --- | --- | --- | --- | --- |
| French | `fr` | Votre message à {sender} | Ceci est une réponse à votre message à {sender}. Ce que vous répondrez apparaîtra dans cette conversation. Si vous n’avez pas écrit à {sender}, merci de ne pas répondre : quelqu’un d’autre a indiqué cette adresse. | |
| Spanish | `es` | Su mensaje a {sender} | Esta es una respuesta a su mensaje a {sender}. Lo que conteste aparecerá en esa conversación. Si no ha escrito a {sender}, no conteste: otra persona ha indicado esta dirección. | |
| German | `de` | Ihre Nachricht an {sender} | Dies ist eine Antwort auf Ihre Nachricht an {sender}. Was Sie antworten, erscheint in dieser Unterhaltung. Falls Sie nicht an {sender} geschrieben haben, antworten Sie bitte nicht: Jemand anderes hat diese Adresse angegeben. | |
| Italian | `it` | Il Suo messaggio a {sender} | Questa è una risposta al Suo messaggio a {sender}. Ciò che risponde comparirà in quella conversazione. Se non ha scritto a {sender}, non risponda: qualcun altro ha indicato questo indirizzo. | |
| Portuguese (Brazil) | `pt` | Sua mensagem para {sender} | Esta é uma resposta à sua mensagem para {sender}. O que você responder aparecerá nessa conversa. Se você não escreveu para {sender}, não responda: outra pessoa informou este endereço. | |
| Dutch | `nl` | Uw bericht aan {sender} | Dit is een antwoord op uw bericht aan {sender}. Wat u terugschrijft, verschijnt in dat gesprek. Hebt u niet aan {sender} geschreven, antwoord dan niet: iemand anders heeft dit adres opgegeven. | |
| Polish | `pl` | Państwa wiadomość do {sender} | To jest odpowiedź na Państwa wiadomość do {sender}. To, co Państwo odpiszą, pojawi się w tej rozmowie. Jeśli to nie Państwo pisali do {sender}, prosimy nie odpowiadać: ten adres podał ktoś inny. | |
| Swedish | `sv` | Ditt meddelande till {sender} | Det här är ett svar på ditt meddelande till {sender}. Det du svarar visas i den konversationen. Om du inte har skrivit till {sender} ska du inte svara: någon annan har angett den här adressen. | |
| Danish | `da` | Din besked til {sender} | Dette er et svar på din besked til {sender}. Det, du svarer, vises i den samtale. Hvis du ikke har skrevet til {sender}, skal du ikke svare: En anden har angivet denne adresse. | |
| Norwegian (Bokmål) | `no` | Meldingen din til {sender} | Dette er et svar på meldingen din til {sender}. Det du svarer, vises i den samtalen. Hvis du ikke har skrevet til {sender}, må du ikke svare: Noen andre har oppgitt denne adressen. | |
| Finnish | `fi` | Viestisi vastaanottajalle {sender} | Tämä on vastaus viestiisi, jonka lähetit vastaanottajalle {sender}. Vastauksesi näkyy samassa keskustelussa. Jos et ole kirjoittanut vastaanottajalle {sender}, älä vastaa: joku muu on antanut tämän osoitteen. | |
| Turkish | `tr` | {sender} için mesajınız | Bu, {sender} için yazdığınız mesajın yanıtıdır. Vereceğiniz yanıt o görüşmede görünür. {sender} için bir mesaj yazmadıysanız lütfen yanıtlamayın: Bu adresi başka biri vermiştir. | |
| Japanese | `ja` | {sender}へのお問い合わせ | このメールは、{sender}へのお問い合わせに対する回答です。ご返信いただいた内容は、その会話に表示されます。{sender}にお問い合わせをされていない場合は、別の方がこのアドレスを入力した可能性がありますので、返信しないでください。 | |
| Korean | `ko` | {sender}에 보내신 메시지 | {sender}에 보내신 메시지에 대한 답변입니다. 회신하신 내용은 해당 대화에 표시됩니다. {sender}에 메시지를 보내신 적이 없다면 다른 사람이 이 주소를 입력한 것이니 회신하지 마세요. | |
| Chinese (simplified) | `zh` | 您发给{sender}的消息 | 这是对您发给{sender}的消息的回复。您回复的内容会显示在该对话中。如果您没有联系过{sender}，请不要回复：是其他人填写了此地址。 | |
| Arabic | `ar` | رسالتك إلى {sender} | هذا رد على رسالتك إلى {sender}. سيظهر ما تكتبه ردًا على هذه الرسالة في تلك المحادثة. إذا لم تراسل {sender}، فيُرجى عدم الرد، لأن شخصًا آخر أدخل هذا العنوان. | |
| Hindi | `hi` | {sender} को भेजा गया आपका संदेश | यह {sender} को भेजे गए आपके संदेश का उत्तर है। आप जो उत्तर देंगे, वह उसी बातचीत में दिखाई देगा। यदि आपने {sender} को संदेश नहीं भेजा है, तो कृपया उत्तर न दें: यह पता किसी और ने दिया है। | |

## The subject and the line of the first email to somebody who has not written

Whom the team wrote to first (SU-073), or whom a member added (SU-058). The first is in place of the subject above until they answer (`openingSubject`), the second in place of the line above, in the first email alone (`opening`). In English: “A message from {sender}” and “This is a message from {sender}. What you write back is shown in that conversation. If it is not meant for you, please do not answer.”

| Language | Code | Subject | First line | Read by, on |
| --- | --- | --- | --- | --- |
| French | `fr` | Un message de {sender} | Ceci est un message de {sender}. Ce que vous répondrez apparaîtra dans cette conversation. S’il ne vous est pas destiné, merci de ne pas répondre. | |
| Spanish | `es` | Un mensaje de {sender} | Este es un mensaje de {sender}. Lo que conteste aparecerá en esa conversación. Si no es para usted, no conteste. | |
| German | `de` | Eine Nachricht von {sender} | Dies ist eine Nachricht von {sender}. Was Sie antworten, erscheint in dieser Unterhaltung. Falls sie nicht für Sie bestimmt ist, antworten Sie bitte nicht. | |
| Italian | `it` | Un messaggio di {sender} | Questo è un messaggio di {sender}. Ciò che risponde comparirà in quella conversazione. Se non è destinato a Lei, non risponda. | |
| Portuguese (Brazil) | `pt` | Uma mensagem de {sender} | Esta é uma mensagem de {sender}. O que você responder aparecerá nessa conversa. Se ela não for para você, não responda. | |
| Dutch | `nl` | Een bericht van {sender} | Dit is een bericht van {sender}. Wat u terugschrijft, verschijnt in dat gesprek. Is het niet voor u bestemd, antwoord dan niet. | |
| Polish | `pl` | Wiadomość od {sender} | To jest wiadomość od {sender}. To, co Państwo odpiszą, pojawi się w tej rozmowie. Jeśli nie jest przeznaczona dla Państwa, prosimy nie odpowiadać. | |
| Swedish | `sv` | Ett meddelande från {sender} | Det här är ett meddelande från {sender}. Det du svarar visas i den konversationen. Om det inte är avsett för dig ska du inte svara. | |
| Danish | `da` | En besked fra {sender} | Dette er en besked fra {sender}. Det, du svarer, vises i den samtale. Hvis den ikke er til dig, skal du ikke svare. | |
| Norwegian (Bokmål) | `no` | En melding fra {sender} | Dette er en melding fra {sender}. Det du svarer, vises i den samtalen. Hvis den ikke er til deg, må du ikke svare. | |
| Finnish | `fi` | Uusi viesti, lähettäjä {sender} | Tämän viestin lähettäjä on {sender}. Vastauksesi näkyy samassa keskustelussa. Jos viestiä ei ole tarkoitettu sinulle, älä vastaa. | |
| Turkish | `tr` | Yeni mesaj, gönderen: {sender} | Bu mesajı gönderen: {sender}. Vereceğiniz yanıt o görüşmede görünür. Mesaj size yönelik değilse lütfen yanıtlamayın. | |
| Japanese | `ja` | {sender}からのメッセージ | このメールは、{sender}からのメッセージです。ご返信いただいた内容は、その会話に表示されます。お心当たりのない場合は、返信しないでください。 | |
| Korean | `ko` | {sender}에서 보낸 메시지 | {sender}에서 보낸 메시지입니다. 회신하신 내용은 해당 대화에 표시됩니다. 본인에게 보낸 메시지가 아니라면 회신하지 마세요. | |
| Chinese (simplified) | `zh` | {sender}发来的消息 | 这是{sender}发来的消息。您回复的内容会显示在该对话中。如果这不是发给您的，请不要回复。 | |
| Arabic | `ar` | رسالة من {sender} | هذه رسالة من {sender}. سيظهر ما تكتبه ردًا عليها في تلك المحادثة. إذا لم تكن موجّهة إليك، فيُرجى عدم الرد. | |
| Hindi | `hi` | {sender} की ओर से एक संदेश | यह {sender} की ओर से एक संदेश है। आप जो उत्तर देंगे, वह उसी बातचीत में दिखाई देगा। यदि यह आपके लिए नहीं है, तो कृपया उत्तर न दें। | |

## Whether it was solved (SU-125)

At the foot of the email whose reply solves a conversation, and on the page that its link opens. They are in `ratingPage`. The question is also the title of the page, Yes and No its two buttons, and the comment a field above them. The last three stand on the page once a button was pressed, and in place of the question once it is too late. “This” is the reply that stands above the question. The title of the page after an answer is “Thank you.” of the subscribe page. They were written on December 28, 2026 by a model, and no fluent person has read them.

| Language | Code | Question | Link | Yes | No | Field | After an answer | Too late | What to do then | Read by, on |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| English | `en` | Did this solve your problem? | Answer Yes or No | Yes | No | Comment (optional) | Your answer is saved. To change it, open the link again within seven days. | This question is closed. | If you still need help, answer the email that brought you here. | |
| French | `fr` | Votre problème est-il résolu ? | Répondre par Oui ou Non | Oui | Non | Commentaire (facultatif) | Votre réponse est enregistrée. Pour la modifier, ouvrez de nouveau le lien dans les sept jours. | Cette question est close. | Si vous avez encore besoin d’aide, répondez à l’e-mail qui vous a mené ici. | |
| Spanish | `es` | ¿Se ha resuelto su problema? | Responder Sí o No | Sí | No | Comentario (opcional) | Su respuesta se ha guardado. Para cambiarla, vuelva a abrir el enlace en un plazo de siete días. | Esta pregunta está cerrada. | Si todavía necesita ayuda, responda al correo que le ha traído aquí. | |
| German | `de` | Ist Ihr Problem damit gelöst? | Mit Ja oder Nein antworten | Ja | Nein | Kommentar (optional) | Ihre Antwort ist gespeichert. Um sie zu ändern, öffnen Sie den Link innerhalb von sieben Tagen erneut. | Diese Frage ist geschlossen. | Falls Sie noch Hilfe brauchen, antworten Sie auf die E-Mail, die Sie hierher geführt hat. | |
| Italian | `it` | Il Suo problema è risolto? | Rispondere Sì o No | Sì | No | Commento (facoltativo) | La Sua risposta è salvata. Per modificarla, apra di nuovo il link entro sette giorni. | Questa domanda è chiusa. | Se ha ancora bisogno di aiuto, risponda all’e-mail che L’ha portata qui. | |
| Portuguese (Brazil) | `pt` | Isso resolveu o seu problema? | Responder Sim ou Não | Sim | Não | Comentário (opcional) | Sua resposta foi salva. Para alterá-la, abra o link novamente em até sete dias. | Esta pergunta está encerrada. | Se você ainda precisar de ajuda, responda ao e-mail que trouxe você até aqui. | |
| Dutch | `nl` | Is uw probleem hiermee opgelost? | Antwoord met Ja of Nee | Ja | Nee | Opmerking (optioneel) | Uw antwoord is opgeslagen. Open de link binnen zeven dagen opnieuw om het te wijzigen. | Deze vraag is gesloten. | Hebt u nog hulp nodig, beantwoord dan de e-mail die u hierheen heeft gebracht. | |
| Polish | `pl` | Czy to rozwiązało Państwa problem? | Odpowiedz: Tak lub Nie | Tak | Nie | Komentarz (opcjonalnie) | Odpowiedź została zapisana. Aby ją zmienić, prosimy ponownie otworzyć link w ciągu siedmiu dni. | To pytanie jest zamknięte. | Jeśli nadal potrzebują Państwo pomocy, prosimy odpowiedzieć na e-mail, z którego pochodzi ten link. | |
| Swedish | `sv` | Löste detta ditt problem? | Svara Ja eller Nej | Ja | Nej | Kommentar (valfritt) | Ditt svar har sparats. Om du vill ändra det öppnar du länken igen inom sju dagar. | Den här frågan är stängd. | Om du fortfarande behöver hjälp kan du svara på mejlet som ledde dig hit. | |
| Danish | `da` | Løste dette dit problem? | Svar Ja eller Nej | Ja | Nej | Kommentar (valgfri) | Dit svar er gemt. Åbn linket igen inden for syv dage for at ændre det. | Dette spørgsmål er lukket. | Hvis du stadig har brug for hjælp, kan du svare på den e-mail, der førte dig hertil. | |
| Norwegian (Bokmål) | `no` | Løste dette problemet ditt? | Svar Ja eller Nei | Ja | Nei | Kommentar (valgfritt) | Svaret ditt er lagret. Åpne lenken igjen innen sju dager for å endre det. | Dette spørsmålet er lukket. | Hvis du fortsatt trenger hjelp, kan du svare på e-posten som førte deg hit. | |
| Finnish | `fi` | Ratkaisiko tämä ongelmasi? | Vastaa Kyllä tai Ei | Kyllä | Ei | Kommentti (valinnainen) | Vastauksesi on tallennettu. Jos haluat muuttaa sitä, avaa linkki uudelleen seitsemän päivän kuluessa. | Tämä kysymys on suljettu. | Jos tarvitset vielä apua, vastaa sähköpostiin, josta tulit tänne. | |
| Turkish | `tr` | Bu, sorununuzu çözdü mü? | Evet veya Hayır yanıtını verin | Evet | Hayır | Yorum (isteğe bağlı) | Yanıtınız kaydedildi. Değiştirmek için bağlantıyı yedi gün içinde yeniden açın. | Bu soru kapatıldı. | Hâlâ yardıma ihtiyacınız varsa sizi buraya getiren e-postayı yanıtlayın. | |
| Japanese | `ja` | 問題は解決しましたか？ | 「はい」か「いいえ」で回答する | はい | いいえ | コメント（任意） | 回答を保存しました。変更するには、7日以内にリンクをもう一度開いてください。 | この質問の受付は終了しました。 | 引き続きサポートが必要な場合は、このページへのリンクが記載されたメールにご返信ください。 | |
| Korean | `ko` | 문제가 해결되었나요? | 예 또는 아니요로 답하기 | 예 | 아니요 | 의견(선택 사항) | 답변이 저장되었습니다. 변경하려면 7일 이내에 링크를 다시 여세요. | 이 질문은 종료되었습니다. | 도움이 더 필요하시면 이 페이지로 안내한 이메일에 회신하세요. | |
| Chinese (simplified) | `zh` | 您的问题解决了吗？ | 回答“是”或“否” | 是 | 否 | 备注（可选） | 您的回答已保存。如需更改，请在七天内再次打开该链接。 | 此问题已关闭。 | 如果您仍需要帮助，请回复带您来到此页面的邮件。 | |
| Arabic | `ar` | هل حُلّت مشكلتك؟ | الإجابة بنعم أو لا | نعم | لا | تعليق (اختياري) | تم حفظ إجابتك. لتغييرها، افتح الرابط مرة أخرى خلال سبعة أيام. | هذا السؤال مغلق. | إذا كنت لا تزال بحاجة إلى المساعدة، فيُرجى الرد على الرسالة التي أوصلتك إلى هنا. | |
| Hindi | `hi` | क्या इससे आपकी समस्या हल हुई? | हाँ या नहीं में उत्तर दें | हाँ | नहीं | टिप्पणी (वैकल्पिक) | आपका उत्तर सहेज लिया गया है। इसे बदलने के लिए सात दिनों के भीतर लिंक फिर से खोलें। | यह प्रश्न बंद हो चुका है। | यदि आपको अब भी सहायता चाहिए, तो उस ईमेल का उत्तर दें जिससे आप यहाँ आए हैं। | |
