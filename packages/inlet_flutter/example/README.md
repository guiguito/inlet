# The example of inlet_flutter

One application with every module of [`inlet_flutter`](../README.md), for Android, iOS, macOS, Windows, Linux and the web, against your own Inlet.

```
cd example
flutter run
```

On its first screen, type the address of your Inlet, a publishable key (`ipk_…`) and the IDs of the databases you want to try. A module without an ID does not start. What you type is kept on the device. Never type a secret key (`isk_…`).

In a browser, the page loads again once you press "Save and start": `Inlet.init` must run before the binding of Flutter is made.

A screen of `lib/` can be copied with the files it takes:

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

The screens take `package:flutter/material.dart`, which works on 3.41 to 3.50. From Flutter 3.50 it is deprecated for the `material_ui` package: the names are the same, so change the import when you copy a screen.

For the config screen, publish the parameters `greeting` (text), `shop_open` (boolean) and `max_items` (number). Signing in on the support screen takes a user token that your backend makes with its secret key.

The tests: `flutter test` here, which runs the screens beside an Inlet in memory.
