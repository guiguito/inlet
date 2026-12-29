extends "res://tests/test_case.gd"
## The demo's scenes (GD-090) load under the project's strict warnings, and each is shown, with no address typed.

const SCREENS: PackedStringArray = ["Connect", "Consent", "Form", "Support", "Config", "Errors", "Sent"]


func test_every_screen_of_the_demo_opens() -> void:
	var main: Node = (load("res://demo/main.tscn") as PackedScene).instantiate()
	tree.root.add_child(main)
	await frames(2)
	for screen: String in SCREENS:
		main.call("show_screen", screen)
		await frames(2)
		var shown: Control = main.get_node("%" + screen)
		check(shown.is_visible_in_tree() and shown.get_child_count() > 0, screen)
	main.queue_free()
	await frames(2)
	# The last screen listens to every payload.
	Inlet.crash.before_send = Callable()
	Inlet.analytics.before_send = Callable()
	Inlet.feedback.before_send = Callable()
	Inlet.support.before_send = Callable()
