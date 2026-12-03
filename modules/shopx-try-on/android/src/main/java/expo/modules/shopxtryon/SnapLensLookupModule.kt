package expo.modules.shopxtryon

import android.content.pm.ApplicationInfo
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.ReactApplicationContext
import com.snap.camerakit.lenses.LensesComponent
import com.snap.camerakit.reactnative.CameraKitContextModule
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.Closeable
import org.json.JSONObject

// Use the session already opened by the React Native wrapper. Its group
// method uses a one-shot Available query; an observer can wait for the exact
// Lens to arrive rather than treating an initial empty result as final.
class SnapLensLookupModule : Module() {
  private val main = Handler(Looper.getMainLooper())
  private var cancelLookup: (() -> Unit)? = null
  private var cancelDiagnostics: (() -> Unit)? = null

  override fun definition() = ModuleDefinition {
    Name("ShopXSnapLensLookup")

    AsyncFunction("inspectLensGroups") { customGroupId: String, sampleGroupId: String, lensId: String ->
      inspectLensGroups(customGroupId, sampleGroupId, lensId)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("applyPublishedLens") { lensId: String, groupId: String, promise: Promise ->
      applyLens(lensId, groupId, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("cancel") { cancelPendingQueries() }.runOnQueue(Queues.MAIN)
    OnDestroy { main.post { cancelPendingQueries() } }
  }

  private fun cameraModule() = (appContext.reactContext as? ReactApplicationContext)
    ?.getNativeModule(CameraKitContextModule::class.java)

  private fun cancelPendingQueries() {
    cancelLookup?.invoke()
    cancelDiagnostics?.invoke()
  }

  private fun isDebuggable(): Boolean {
    val flags = appContext.reactContext?.applicationInfo?.flags ?: 0
    return (flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
  }

  private fun inspectLensGroups(customGroupId: String, sampleGroupId: String, lensId: String) {
    if (!isDebuggable()) return
    cancelDiagnostics?.invoke()
    val session = cameraModule()?.currentSession ?: return
    val groups = mapOf("custom" to customGroupId, "sample" to sampleGroupId)
    val observations = mutableListOf<Closeable>()
    val reported = mutableMapOf<String, String>()
    val reportedLenses = mutableMapOf<String, List<Pair<String, String?>>>()
    var finished = false
    val deadline = Runnable {
      for ((label, id) in groups) {
        if (id.isNotBlank() && label !in reported) Log.i(TAG, "$label repository callback=timeout")
      }
      cancelDiagnostics?.invoke()
    }
    cancelDiagnostics = {
      finished = true
      main.removeCallbacks(deadline)
      observations.forEach { runCatching { it.close() } }
      cancelDiagnostics = null
    }
    main.postDelayed(deadline, 12_000)
    for ((label, id) in groups) {
      if (id.isBlank()) {
        Log.i(TAG, "$label repository callback=unconfigured")
        continue
      }
      Log.i(TAG, "$label request group=${diagnosticId(id)}")
      try {
        observations += session.lenses.repository.observe(LensesComponent.Repository.QueryCriteria.Available(id)) { result ->
          main.post {
            if (finished) return@post
            val status = repositoryStatus(result, lensId.takeIf { label == "custom" })
            if (reported.put(label, status) != status) Log.i(TAG, "$label repository callback=$status")
            val lenses = lensDetails(result)
            if (reportedLenses.put(label, lenses) != lenses) logLenses(label, lenses)
          }
        }
      } catch (error: Exception) {
        reported[label] = "query-error"
        Log.w(TAG, "$label repository callback=query-error exception=${error.javaClass.simpleName}")
      }
    }
  }

  private fun repositoryStatus(result: LensesComponent.Repository.Result, lensId: String?): String {
    val lenses = (result as? LensesComponent.Repository.Result.Some)?.lenses
    val status = if (lenses == null) "none" else "some"
    val match = lensId?.let { id -> " match=${lenses.orEmpty().any { it.id.equals(id, ignoreCase = true) }}" }.orEmpty()
    return "$status count=${lenses.orEmpty().size}$match"
  }

  private fun lensDetails(result: LensesComponent.Repository.Result): List<Pair<String, String?>> =
    (result as? LensesComponent.Repository.Result.Some)?.lenses.orEmpty().map { it.id to it.name }

  private fun logLenses(label: String, lenses: List<Pair<String, String?>>) {
    lenses.forEachIndexed { index, (id, name) ->
      val displayName = name?.let(JSONObject::quote) ?: "null"
      Log.i(TAG, "$label Lens ${index + 1}/${lenses.size} id=${diagnosticId(id)} name=$displayName")
    }
  }

  private fun diagnosticId(id: String) = if (ID_FORMAT.matches(id)) id else "[nonstandard ID]"

  private fun applyLens(lensId: String, groupId: String, promise: Promise) {
    cancelLookup?.invoke()
    val module = cameraModule()
    val session = module?.currentSession
    if (session == null) {
      promise.resolve("session-missing")
      return
    }

    var observation: Closeable? = null
    var processorObservation: Closeable? = null
    var finished = false
    var applying = false
    var receivedCallback = false
    var timeout: Runnable? = null
    var lastStatus: String? = null
    var lastLenses: List<Pair<String, String?>>? = null
    val logDiagnostics = isDebuggable()
    if (logDiagnostics) Log.i(TAG, "exact request group=${diagnosticId(groupId)} lens=${diagnosticId(lensId)}")
    fun finish(outcome: String) {
      if (finished) return
      finished = true
      timeout?.let(main::removeCallbacks)
      runCatching { observation?.close() }
      observation = null
      runCatching { processorObservation?.close() }
      processorObservation = null
      cancelLookup = null
      if (logDiagnostics) Log.i(TAG, "exact Lens outcome=$outcome")
      promise.resolve(outcome)
    }

    fun setDeadline(milliseconds: Long, outcome: () -> String) {
      timeout?.let(main::removeCallbacks)
      val action = Runnable { finish(outcome()) }
      timeout = action
      main.postDelayed(action, milliseconds)
    }

    cancelLookup = { finish("cancelled") }
    setDeadline(15_000) { if (receivedCallback) "no-result" else "repository-timeout" }
    try {
      observation = session.lenses.repository.observe(
        LensesComponent.Repository.QueryCriteria.ById(lensId, groupId)
      ) { result ->
        val lens = (result as? LensesComponent.Repository.Result.Some)?.lenses
          ?.firstOrNull { it.id.equals(lensId, ignoreCase = true) }
        main.post {
          if (finished) return@post
          receivedCallback = true
          if (logDiagnostics) {
            val status = repositoryStatus(result, lensId)
            if (status != lastStatus) Log.i(TAG, "exact repository callback=$status")
            lastStatus = status
            val lenses = lensDetails(result)
            if (lenses != lastLenses) logLenses("exact", lenses)
            lastLenses = lenses
          }
          if (lens == null || applying) return@post
          if (module.currentSession !== session) {
            finish("cancelled")
            return@post
          }
          applying = true
          setDeadline(25_000) { "first-frame-timeout" }
          try {
            val processor = session.lenses.processor
            processorObservation = processor.observe { event ->
              if (event is LensesComponent.Processor.Event.FirstFrameProcessed && event.lens.id == lens.id) {
                main.post {
                  if (!finished) {
                    if (logDiagnostics) Log.i(TAG, "exact Lens first frame processed id=${diagnosticId(event.lens.id)}")
                    finish("applied")
                  }
                }
              }
            }
            processor.apply(lens) { applied ->
              main.post {
                if (logDiagnostics && !finished) Log.i(TAG, "exact processor accepted=$applied")
                if (!applied) finish("apply-rejected")
              }
            }
          } catch (error: Exception) {
            if (logDiagnostics) Log.w(TAG, "exact apply exception=${error.javaClass.simpleName}")
            finish("apply-error")
          }
        }
      }
    } catch (error: Exception) {
      if (logDiagnostics) Log.w(TAG, "exact repository exception=${error.javaClass.simpleName}")
      finish("repository-error")
    }
  }

  private companion object {
    const val TAG = "ShopXSnap"
    val ID_FORMAT = Regex("[0-9]{1,20}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
  }
}
