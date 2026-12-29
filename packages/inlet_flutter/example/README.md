# The example of inlet_flutter

One application with every module of [`inlet_flutter`](../README.md), for Android, iOS, macOS, Windows, Linux and the web, against your own Inlet.

```
cd example
flutter run
```

On its first screen, type the address of your Inlet, a publishable key (`ipk_…`) and the IDs of the databases you want to try. A module without an ID does not start. What you type is kept on the device. Never type a secret key (`isk_…`).

In a browser, the page loads again once you press "Save and start": `Inlet.init` must run before the binding of Flutter is made.

Each screen of `lib/` is a file you can copy:

| File | |
| --- | --- |
| `start.dart` | `Inlet.init` and the consent |
| `hooks.dart` | the hooks and `getUserToken`, functions of the application |
| `consent_screen.dart` | asking before counting |
| `form_screen.dart` | a feedback form with every type of question |
| `support_screen.dart`, `conversation_screen.dart` | conversations, pictures shown before they leave, a rating |
| `config_screen.dart` | values that the team changes |
| `errors_screen.dart` | a button for each kind of error, and one that ends the process |
| `log_screen.dart` | what the SDK sends and says |
| `private.dart` | a person's words, kept out of Flutter's diagnostics |

The screens take `package:flutter/material.dart`, which works on 3.41 to 3.50. From Flutter 3.50 it is deprecated for the `material_ui` package: the names are the same, so change the import when you copy a screen.

For the config screen, publish the parameters `greeting` (text), `shop_open` (boolean) and `max_items` (number). Signing in on the support screen takes a user token that your backend makes with its secret key.

The tests: `flutter test` here, which runs the screens beside an Inlet in memory.
