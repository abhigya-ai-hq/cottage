package ai.cottage.app.dictation

import android.content.SharedPreferences
import android.util.Log

internal class SharedPreferencesVolumeMuteStore(
    private val prefs: SharedPreferences,
    private val streams: IntArray,
) : VolumeMuteStore {
    override fun save(volumes: IntArray): Boolean {
        val editor = prefs.edit().putBoolean(KEY_PENDING, true)
        for (index in streams.indices) {
            val key = volumeKey(streams[index])
            val volume = volumes.getOrElse(index) { -1 }
            if (volume >= 0) editor.putInt(key, volume) else editor.remove(key)
        }
        val saved = editor.commit()
        if (!saved) Log.w(TAG, "Failed to persist dictation tone mute marker")
        return saved
    }

    override fun load(): IntArray? {
        if (!prefs.getBoolean(KEY_PENDING, false)) return null
        return IntArray(streams.size) { index ->
            prefs.getInt(volumeKey(streams[index]), -1)
        }
    }

    override fun clear(): Boolean {
        val editor = prefs.edit().remove(KEY_PENDING)
        for (stream in streams) editor.remove(volumeKey(stream))
        val cleared = editor.commit()
        if (!cleared) Log.w(TAG, "Failed to clear dictation tone mute marker")
        return cleared
    }

    private fun volumeKey(stream: Int) = "$VOLUME_PREFIX$stream"

    companion object {
        const val PREFS_NAME = "cottage_dictation_tone_mute"
        private const val KEY_PENDING = "pending"
        private const val VOLUME_PREFIX = "volume_"
        private const val TAG = "DictationToneSilencer"
    }
}
