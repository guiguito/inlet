# Example

The smallest start. Keep your own `MyApp`.

```dart
import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

void main() {
  Inlet.init(
    baseUrl: 'https://inlet.example.com',
    publishableKey: 'ipk_…',
    release: const InletRelease('1.4.0'),
    crash: const CrashOptions(databaseId: 'cdb_…'),
    app: () => runApp(const MyApp()),
  );
}
```

`lib/` of this folder is one application with every module; its [README](README.md) says how to run it. To copy a screen, take its file and these:

| Screen | | Take with it |
| --- | --- | --- |
| `start.dart` | `Inlet.init` and the consent | `hooks.dart`, `settings.dart`, `kept_io.dart`, `kept_web.dart` |
| `hooks.dart` | the hooks and `getUserToken` | nothing |
| `consent_screen.dart` | asking before counting | `page.dart`, `start.dart` and what it takes |
| `form_screen.dart` | a feedback form with every type of question | `page.dart`, `pictures.dart`, `private.dart` |
| `support_screen.dart` | the conversations, a first message, signing in | `conversation_screen.dart`, `hooks.dart`, `page.dart`, `private.dart` |
| `conversation_screen.dart` | one conversation, pictures shown before they leave, a rating | `page.dart`, `pictures.dart`, `private.dart` |
| `config_screen.dart` | values that the team changes | `page.dart` |
| `errors_screen.dart` | a button for each kind of error, and one that ends the process | `page.dart`, `kept_io.dart`, `kept_web.dart` |
| `log_screen.dart` | what the SDK sends and says | `hooks.dart`, `page.dart`, `private.dart` |

`page.dart` is the frame of a screen and `Field`, `private.dart` keeps a person's words out of Flutter's diagnostics, `pictures.dart` picks a picture and shows it before anything of it leaves, `hooks.dart` is the application's own functions, and `kept_io.dart` with `kept_web.dart` keep what was typed. `pictures.dart` takes `image_picker`, `conversation_screen.dart` takes `url_launcher`.
