extends RefCounted
## The threads on which what goes wrong is the SDK's own, or a hook's, and no error of the game (GD-013, GD-014, GD-045). Read
## by the engine's logger, from any thread.

static var _lock := Mutex.new()
# How deep each is, and whether a script failed there.
static var _depths: Dictionary[int, int] = {}
static var _broken: Dictionary[int, bool] = {}


static func begin() -> void:
	var thread := OS.get_thread_caller_id()
	_lock.lock()
	_depths[thread] = _depths.get(thread, 0) + 1
	_lock.unlock()


## Whether a script failed since `begin`, which a release export never says.
static func end() -> bool:
	var thread := OS.get_thread_caller_id()
	_lock.lock()
	var is_broken := _broken.erase(thread)
	_depths[thread] = _depths.get(thread, 1) - 1
	if _depths[thread] <= 0:
		_depths.erase(thread)
	_lock.unlock()
	return is_broken


## Whether an error of the thread that asks is to be left alone.
static func hears(is_of_a_script: bool) -> bool:
	var thread := OS.get_thread_caller_id()
	_lock.lock()
	var is_quiet := _depths.has(thread)
	if is_quiet and is_of_a_script:
		_broken[thread] = true
	_lock.unlock()
	return is_quiet
