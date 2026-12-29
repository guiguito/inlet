extends RefCounted
## The page a web build runs in (GD-034). A hidden page stops the engine's loop, so that what is sent then is sent from within
## the page's own event, by the browser's `fetch` with `keepalive`, without `eval`.

const Requests := preload("requests.gd")

## Browsers let 64 KiB of such requests be on their way for one page.
const MOST_ON_THE_WAY := 60 * 1024

## The page is hidden, or closed. What is connected runs at once, inside the event: nothing awaited there is sure to come back.
signal hidden()
signal shown()

var _requests: Requests
var _window: JavaScriptObject
var _document: JavaScriptObject
var _on_the_way := 0
var _is_hidden := false
var _next := 0
# What the page calls is to be held, or the engine lets it go.
var _listeners: Array[JavaScriptObject] = []
var _held: Dictionary[int, Array] = {}


func _init(requests: Requests) -> void:
	_requests = requests
	_window = JavaScriptBridge.get_interface("window")
	_document = JavaScriptBridge.get_interface("document")
	if _window == null or _document == null:
		return
	_listen(_document, "visibilitychange", _changed)
	# Safari closes a page without the event before, and may bring it back as it was.
	_listen(_window, "pagehide", _set_hidden.bind(true).unbind(1))
	_listen(_window, "pageshow", _set_hidden.bind(false).unbind(1))


@warning_ignore_start("unsafe_method_access")


func _listen(to: JavaScriptObject, event: String, with: Callable) -> void:
	var listener := JavaScriptBridge.create_callback(with)
	_listeners.append(listener)
	to.addEventListener(event, listener)


## Calls something by the page's own timer, which goes on for a tab that is not looked at, where the engine's stands still.
func every(seconds: float, what: Callable) -> void:
	if _window == null:
		return
	var listener := JavaScriptBridge.create_callback(func(_arguments: Array) -> void: what.call())
	_listeners.append(listener)
	_window.setInterval(listener, seconds * 1000.0)


func _changed(_event: Array) -> void:
	_set_hidden(str(_document["visibilityState"]) == "hidden")


# Both events come when a page closes: it is said once.
func _set_hidden(is_hidden: bool) -> void:
	if is_hidden == _is_hidden:
		return
	_is_hidden = is_hidden
	if is_hidden:
		hidden.emit()
	else:
		shown.emit()


## Sends a request that outlives the page. False when it was not sent, because 60 KiB are on their way or there is no page:
## what it held waits. `answered` is called with the status, if the page is still there: 0 for none, and for an answer that is no
## JSON, which Inlet's always is. The body is not read.
func send_and_leave(path: String, headers: Dictionary, body: String, answered: Callable = Callable()) -> bool:
	var size := body.to_utf8_buffer().size()
	if _window == null or _on_the_way + size > MOST_ON_THE_WAY:
		return false
	var options: JavaScriptObject = JavaScriptBridge.create_object("Object")
	var sent: JavaScriptObject = JavaScriptBridge.create_object("Object")
	var all := _requests.headers_for(path, headers, true)
	for name: String in all:
		sent[name] = str(all[name])
	options["method"] = "POST"
	options["keepalive"] = true
	# A redirect is of a sign-in page: the yes behind it is none of Inlet's.
	options["redirect"] = "error"
	options["headers"] = sent
	options["body"] = body
	var promise: Variant = _window.fetch(_requests.url(path), options)
	if not promise is JavaScriptObject:
		return false
	_on_the_way += size
	_next += 1
	var number := _next
	var came := func(arguments: Array) -> void: _came(number, size, answered, arguments)
	var on_answer := JavaScriptBridge.create_callback(came)
	var on_failure := JavaScriptBridge.create_callback(came)
	_held[number] = [on_answer, on_failure]
	var waiting: JavaScriptObject = promise
	waiting.then(on_answer, on_failure)
	return true


func _came(number: int, size: int, answered: Callable, arguments: Array) -> void:
	_on_the_way -= size
	# Not here: it is the callback that runs.
	_let_go.call_deferred(number)
	var status := 0
	if not arguments.is_empty() and arguments[0] is JavaScriptObject:
		var answer: JavaScriptObject = arguments[0]
		var code: Variant = answer["status"]
		# Untyped: typed, `get` would be the engine's own, not the headers'.
		var headers: Variant = answer["headers"]
		if (code is int or code is float) and str(headers.get("content-type")).contains("json"):
			status = code
	if answered.is_valid():
		answered.call(status)


func _let_go(number: int) -> void:
	_held.erase(number)
