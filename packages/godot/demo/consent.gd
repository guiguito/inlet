extends VBoxContainer
## Ask before counting (the law of where your players are may require it). The answer is kept by the game, and given again at
## every start.

const KEPT := "user://demo.cfg"

@onready var yes: Button = %Yes
@onready var no: Button = %No
@onready var forget: Button = %Forget
@onready var event: Button = %Event
@onready var shop: Button = %Shop
@onready var state: Label = %State


func _ready() -> void:
	yes.pressed.connect(answer.bind(true))
	no.pressed.connect(answer.bind(false))
	forget.pressed.connect(forget_me)
	event.pressed.connect(func() -> void:
		Inlet.analytics.track("level_won", {"params": {"level": 3, "seconds": 48.5}})
		state.text = "Tracked level_won.")
	shop.pressed.connect(func() -> void:
		Inlet.analytics.screen("Shop")
		state.text = "Said that the player sees the shop.")
	visibility_changed.connect(_show)
	# The yes of an earlier start, once the modules have started: Connect's screen, or the settings, come first.
	_give_again.call_deferred()


func _give_again() -> void:
	var kept := ConfigFile.new()
	if kept.load(KEPT) == OK and kept.get_value("player", "consent", false) == true:
		Inlet.analytics.set_enabled(true)
		Inlet.config.set_installation_id_enabled(true)


func answer(is_yes: bool) -> void:
	_keep(is_yes)
	# No also forgets: without it the ID made after an earlier yes would stay.
	Inlet.analytics.set_enabled(is_yes, not is_yes)
	Inlet.config.set_installation_id_enabled(is_yes)
	_show()


func forget_me() -> void:
	answer(false)
	state.text = "The ID and everything kept with it are deleted."


func _keep(is_yes: bool) -> void:
	var kept := ConfigFile.new()
	kept.load(KEPT)
	kept.set_value("player", "consent", is_yes)
	kept.save(KEPT)


func _show() -> void:
	if not is_visible_in_tree():
		return
	var id := Inlet.analytics.get_installation_id()
	state.text = "Counting. Installation %s." % id if id != "" else "Not counting. Nothing about you is kept for analytics."
