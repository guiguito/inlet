// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import '../core/core.dart';
import 'outbox.dart';
import 'secret.dart';
import 'support.dart';

/// Somebody signs in or out in a run without customer support: the secret that an earlier run left is theirs from now on, or goes, and
/// so is what nobody had written (SU-163, SU-165).
void followWithoutSupport(InletCore core, String? userId) {
  final owner = SupportModule.ownerOf(userId);
  DeviceSecret(core.store).follow(owner);
  if (owner.isNotEmpty) Outbox(core).stamp(owner);
  SupportModule.tellTheClosing(owner);
}
