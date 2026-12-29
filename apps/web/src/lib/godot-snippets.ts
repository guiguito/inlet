/**
 * The Godot snippet of each Integrate place (Godot SDK PRD GD-093, section 8.1): the Project Settings to fill in, as comments,
 * then the code, consent first as UX Analytics AN-186 says. Written against `packages/godot/addons/inlet`:
 * `npm run godot:examples` writes them to tests/examples/snippets.json, which `tests/unit/test_readme.gd` parses and runs
 * against the addon, and `godot-examples.test.ts` fails when the two differ.
 */

export type GodotSnippet = { runtime: 'Godot'; code: string; note: string };

const NOTE = 'No npm package: copy the addon’s addons/inlet folder into your project and turn the plugin on. Its README has the five steps and every option.';

type Target = { baseUrl: string; publishableKey: string; databaseId: string };

function snippet(kind: string, options: Target, more: [string, string][], code: string): GodotSnippet {
  const settings: [string, string][] = [['base_url', options.baseUrl], ['publishable_key', options.publishableKey], [`${kind}/database_id`, options.databaseId], ...more];
  return {
    runtime: 'Godot',
    note: NOTE,
    code: `# Project Settings > Inlet
${settings.map(([name, value]) => `#   ${name}  ${value}`).join('\n')}
# and your game's version under Application > Config > Version.

${code}`,
  };
}

export const godotCrashSnippet = (options: Target) =>
  snippet('crash', options, [], `extends Node

# A run from the editor sends nothing unless the setting send_from_editor is on.
# Errors are captured by themselves. A released game reports no script error (Godot leaves out
# the code that finds them): where your game can tell something is wrong, say so.
func save_failed() -> void:
\tInlet.crash.capture_error("SaveFailed", "The save file could not be written.")`);

export const godotAnalyticsSnippet = (options: Target) =>
  snippet('analytics', options, [['analytics/enabled', 'off'], ['config/installation_id', 'off']], `extends Node

# A run from the editor sends nothing unless the setting send_from_editor is on.
# Nothing is stored or sent until the player agrees. Connect your Yes button to this, and call
# it at later starts only if your game saved that yes.
func on_consent() -> void:
\tInlet.analytics.set_enabled(true)
\tInlet.config.set_installation_id_enabled(true)
\tInlet.analytics.track("checkout_completed", {"params": {"plan": "pro"}})`);

export const godotConfigSnippet = (options: Target) =>
  snippet('config', options, [['config/installation_id', 'off'], ['config/defaults_file', 'res://inlet-defaults.json']], `extends Node

# Save the JSON of "Defaults for your code" as res://inlet-defaults.json, and include *.json in your export preset.
func _ready() -> void:
\tawait Inlet.config.ready(1.5) # in your loading screen
\tif Inlet.config.get_bool("new_checkout"):
\t\tprint("The new checkout")

# In your consent callback, once the player agrees:
func on_consent() -> void:
\tInlet.config.set_installation_id_enabled(true)`);

export const godotFeedbackSnippet = (options: Target) =>
  snippet('feedback', options, [], `extends Control

var session: InletFeedbackSession

func _ready() -> void:
\tvar made: Dictionary = await Inlet.feedback.create_session()
\tif made["ok"]:
\t\tsession = made["value"]
\t\tsession.changed.connect(_on_changed) # draw your controls from the snapshot
\t\t_on_changed(session.get_snapshot())

func _on_changed(snapshot: Dictionary) -> void:
\tprint(snapshot["page"])

func answer(question_id: String, text: String) -> void:
\tsession.set_answer(question_id, {"value": text})

func send() -> void:
\tif session != null:
\t\tawait session.submit() # kept and sent later if the network is down`);

/** Where people sign in, a hook besides the screen: a hook set by a screen would end with it. */
export function godotSupportSnippets(options: Target & { signIn: boolean }): { runtime: string; code: string; note: string }[] {
  const screen = snippet('support', options, [], `extends Control

var conversation: InletConversation

func write(text: String) -> void:
\tconversation = Inlet.support.open_conversation(text)
\tconversation.changed.connect(_on_changed) # a method, so that it ends with the scene

func _on_changed(snapshot: Dictionary) -> void:
\tprint(snapshot["entries"]) # draw them; show a person's words in a Label

func hide_screen() -> void:
\tif conversation != null:
\t\tconversation.release() # no longer shown`);
  if (!options.signIn) return [screen];
  return [
    screen,
    {
      runtime: 'Godot sign-in',
      note: 'Add this script as an autoload (Project Settings > Globals > Autoload): once the node that holds get_user_token is freed, no token comes and messages wait.',
      code: `# An autoload, below Inlet.
extends Node

func _ready() -> void:
\tInlet.support.get_user_token = ask_your_backend
\t# At every start: who is signed in, or nobody. And again at every sign-in and sign-out.
\tInlet.set_user_id(null) # your player's ID, or null

# Ask your server, which holds the secret key. The token, false when nobody is signed in,
# or null when you could not get one.
func ask_your_backend() -> Variant:
\treturn false`,
    },
  ];
}
