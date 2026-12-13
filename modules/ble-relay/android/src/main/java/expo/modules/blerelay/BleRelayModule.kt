package expo.modules.blerelay

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.ParcelUuid
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

// PriorityCare Bluetooth SOS relay. Broadcasts one short message at a time (part A in the
// advertisement, part B in the scan response) and reports every PriorityCare message it hears.
// What the bytes mean is decided in src/lib/bleRelay.js; this file only moves bytes.
// Permissions are asked for in JS (ensureBlePermissions) before any of this runs.
@SuppressLint("MissingPermission")
class BleRelayModule : Module() {
  private val uuidA = ParcelUuid.fromString("00005043-0000-1000-8000-00805f9b34fb") // "PC"
  private val uuidB = ParcelUuid.fromString("00005044-0000-1000-8000-00805f9b34fb") // "PD"

  private var advertising: AdvertiseCallback? = null
  private var scanning: ScanCallback? = null
  private var lastError: String? = null

  private fun adapter(): BluetoothAdapter? {
    val ctx = appContext.reactContext ?: return null
    return (ctx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
  }

  private fun hex(bytes: ByteArray?): String? = bytes?.joinToString("") { "%02x".format(it) }
  private fun unhex(text: String): ByteArray {
    val clean = text.trim()
    return ByteArray(clean.length / 2) { i -> clean.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
  }

  private fun stopAdvertisingInternal() {
    val cb = advertising ?: return
    advertising = null
    try { adapter()?.bluetoothLeAdvertiser?.stopAdvertising(cb) } catch (e: Exception) { lastError = e.message }
  }

  private fun stopScanInternal() {
    val cb = scanning ?: return
    scanning = null
    try { adapter()?.bluetoothLeScanner?.stopScan(cb) } catch (e: Exception) { lastError = e.message }
  }

  override fun definition() = ModuleDefinition {
    Name("BleRelay")
    Events("onPacket")

    // { supported, enabled, canAdvertise, scanning, advertising, error }
    Function("state") {
      val a = try { adapter() } catch (e: Exception) { null }
      val enabled = try { a?.isEnabled == true } catch (e: Exception) { false }
      mapOf(
        "supported" to (a != null),
        "enabled" to enabled,
        "canAdvertise" to (enabled && try { a?.bluetoothLeAdvertiser != null } catch (e: Exception) { false }),
        "scanning" to (scanning != null),
        "advertising" to (advertising != null),
        "error" to lastError
      )
    }

    // Replaces what this phone is broadcasting. a and b are hex; b may be empty.
    Function("advertise") { a: String, b: String ->
      stopAdvertisingInternal()
      val adv = try { adapter()?.bluetoothLeAdvertiser } catch (e: Exception) { lastError = e.message; null }
      if (adv == null) return@Function false
      val settings = AdvertiseSettings.Builder()
        .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
        .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
        .setConnectable(false)
        .setTimeout(0)
        .build()
      val data = AdvertiseData.Builder()
        .setIncludeDeviceName(false)
        .setIncludeTxPowerLevel(false)
        .addServiceData(uuidA, unhex(a))
        .build()
      val cb = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) { lastError = null }
        override fun onStartFailure(errorCode: Int) {
          lastError = "advertise failed ($errorCode)"
          if (advertising === this) advertising = null
        }
      }
      try {
        if (b.isNotEmpty()) {
          val scanResponse = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .setIncludeTxPowerLevel(false)
            .addServiceData(uuidB, unhex(b))
            .build()
          adv.startAdvertising(settings, data, scanResponse, cb)
        } else {
          adv.startAdvertising(settings, data, cb)
        }
        advertising = cb
        true
      } catch (e: Exception) {
        lastError = e.message
        false
      }
    }

    Function("stopAdvertise") { stopAdvertisingInternal() }

    // Listens for nearby PriorityCare messages. Each one arrives as an onPacket event { a, b, rssi }.
    Function("startScan") {
      if (scanning != null) return@Function true
      val scanner = try { adapter()?.bluetoothLeScanner } catch (e: Exception) { lastError = e.message; null }
      if (scanner == null) return@Function false
      val cb = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult?) {
          val record = result?.scanRecord ?: return
          val a = record.getServiceData(uuidA) ?: return
          sendEvent("onPacket", mapOf("a" to hex(a), "b" to hex(record.getServiceData(uuidB)), "rssi" to result.rssi))
        }
        override fun onScanFailed(errorCode: Int) {
          lastError = "scan failed ($errorCode)"
          if (scanning === this) scanning = null
        }
      }
      val settings = ScanSettings.Builder()
        .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
        .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
        .build()
      try {
        scanner.startScan(null, settings, cb)
        scanning = cb
        true
      } catch (e: Exception) {
        lastError = e.message
        false
      }
    }

    Function("stopScan") { stopScanInternal() }

    // AES-128-CTR. The same call scrambles and unscrambles. All values are hex.
    Function("aesCtr") { keyHex: String, ivHex: String, dataHex: String ->
      val cipher = Cipher.getInstance("AES/CTR/NoPadding")
      cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(unhex(keyHex), "AES"), IvParameterSpec(unhex(ivHex)))
      hex(cipher.doFinal(unhex(dataHex)))
    }

    OnDestroy {
      stopAdvertisingInternal()
      stopScanInternal()
    }
  }
}
