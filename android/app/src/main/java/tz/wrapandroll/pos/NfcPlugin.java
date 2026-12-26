package tz.wrapandroll.pos;

import android.app.Activity;
import android.nfc.FormatException;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.tech.Ndef;
import android.nfc.tech.NdefFormatable;
import android.os.Bundle;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

@CapacitorPlugin(name = "NativeNfc")
public class NfcPlugin extends Plugin {
    private NfcAdapter adapter;
    private NfcAdapter.ReaderCallback readerCallback;
    private volatile JSArray pendingRecords;
    private volatile PluginCall pendingCall;

    @Override
    public void load() {
        adapter = NfcAdapter.getDefaultAdapter(getContext());
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", adapter != null);
        result.put("enabled", adapter != null && adapter.isEnabled());
        call.resolve(result);
    }

    @PluginMethod
    public void read(PluginCall call) {
        if (!ensureNfc(call)) return;
        pendingRecords = null;
        pendingCall = call;
        startReader(false);
    }

    @PluginMethod
    public void write(PluginCall call) {
        if (!ensureNfc(call)) return;
        JSArray records = call.getArray("records");
        if (records == null) {
            call.reject("No NFC records were provided.");
            return;
        }
        pendingRecords = records;
        pendingCall = call;
        startReader(true);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopReader();
        pendingCall = null;
        pendingRecords = null;
        call.resolve();
    }

    private boolean ensureNfc(PluginCall call) {
        if (adapter == null) {
            call.reject("This Android device does not support NFC.");
            return false;
        }
        if (!adapter.isEnabled()) {
            call.reject("Turn on NFC in Android settings, then try again.");
            return false;
        }
        return true;
    }

    private void startReader(boolean writing) {
        Activity activity = getActivity();
        if (readerCallback == null) {
            readerCallback = (tag) -> {
                if (pendingCall == null) return;
                if (pendingRecords != null) {
                    writeTag(tag, pendingCall, pendingRecords);
                } else {
                    readTag(tag, pendingCall);
                }
            };
        }
        Bundle options = new Bundle();
        options.putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 125);
        activity.runOnUiThread(() -> adapter.enableReaderMode(
            activity,
            readerCallback,
            NfcAdapter.FLAG_READER_NFC_A
                | NfcAdapter.FLAG_READER_NFC_B
                | NfcAdapter.FLAG_READER_NFC_F
                | NfcAdapter.FLAG_READER_NFC_V
                | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK,
            options
        ));
    }

    private void stopReader() {
        if (adapter != null && getActivity() != null) {
            getActivity().runOnUiThread(() -> adapter.disableReaderMode(getActivity()));
        }
    }

    private void readTag(Tag tag, PluginCall call) {
        try {
            Ndef ndef = Ndef.get(tag);
            NdefMessage message = null;
            if (ndef != null) {
                ndef.connect();
                message = ndef.getNdefMessage();
                ndef.close();
            }
            JSArray records = new JSArray();
            if (message != null) {
                for (NdefRecord record : message.getRecords()) {
                    JSObject item = summarizeRecord(record);
                    records.put(item);
                }
            }
            JSObject result = new JSObject();
            result.put("records", records);
            stopReader();
            pendingCall = null;
            call.resolve(result);
        } catch (Exception error) {
            stopReader();
            pendingCall = null;
            call.reject(error.getMessage() == null ? "Could not read this NFC tag." : error.getMessage(), error);
        }
    }

    private void writeTag(Tag tag, PluginCall call, JSArray recordsJson) {
        try {
            List<NdefRecord> ndefRecords = buildRecords(recordsJson);
            NdefMessage message = new NdefMessage(ndefRecords.toArray(new NdefRecord[0]));
            Ndef ndef = Ndef.get(tag);
            if (ndef != null) {
                ndef.connect();
                if (!ndef.isWritable()) throw new IllegalStateException("This NFC tag is read-only.");
                if (ndef.getMaxSize() < message.toByteArray().length) {
                    throw new IllegalStateException("This NFC tag does not have enough storage.");
                }
                ndef.writeNdefMessage(message);
                ndef.close();
            } else {
                NdefFormatable formatable = NdefFormatable.get(tag);
                if (formatable == null) throw new IllegalStateException("This NFC tag cannot store NDEF records.");
                formatable.connect();
                formatable.format(message);
                formatable.close();
            }
            JSObject result = new JSObject();
            result.put("written", true);
            result.put("count", ndefRecords.size());
            stopReader();
            pendingCall = null;
            pendingRecords = null;
            call.resolve(result);
        } catch (Exception error) {
            stopReader();
            pendingCall = null;
            pendingRecords = null;
            call.reject(error.getMessage() == null ? "Could not write this NFC tag." : error.getMessage(), error);
        }
    }

    private List<NdefRecord> buildRecords(JSArray records) throws Exception {
        List<Object> values = records.toList();
        List<NdefRecord> output = new ArrayList<>();
        for (Object value : values) {
            if (!(value instanceof java.util.Map)) throw new IllegalArgumentException("Invalid NFC record.");
            java.util.Map<?, ?> record = (java.util.Map<?, ?>) value;
            String type = String.valueOf(record.get("recordType"));
            Object dataValue = record.get("data");
            if ("text".equals(type)) {
                String text = String.valueOf(dataValue);
                byte[] language = "en".getBytes(StandardCharsets.US_ASCII);
                byte[] textBytes = text.getBytes(StandardCharsets.UTF_8);
                byte[] payload = new byte[language.length + textBytes.length + 1];
                payload[0] = (byte) language.length;
                System.arraycopy(language, 0, payload, 1, language.length);
                System.arraycopy(textBytes, 0, payload, language.length + 1, textBytes.length);
                output.add(new NdefRecord(NdefRecord.TNF_WELL_KNOWN, NdefRecord.RTD_TEXT, new byte[0], payload));
            } else if ("url".equals(type) || "absolute-url".equals(type)) {
                output.add(NdefRecord.createUri(String.valueOf(dataValue)));
            } else if ("android.com:pkg".equals(type)) {
                output.add(NdefRecord.createApplicationRecord(String.valueOf(dataValue)));
            } else if ("mime".equals(type)) {
                String mediaType = String.valueOf(record.get("mediaType"));
                byte[] payload = bytesFromData(dataValue);
                output.add(NdefRecord.createMime(mediaType, payload));
            } else {
                throw new IllegalArgumentException("Unsupported NFC record type: " + type);
            }
        }
        return output;
    }

    private byte[] bytesFromData(Object data) {
        if (data == null) return new byte[0];
        if (data instanceof List) {
            List<?> values = (List<?>) data;
            byte[] bytes = new byte[values.size()];
            for (int i = 0; i < values.size(); i++) bytes[i] = (byte) ((Number) values.get(i)).intValue();
            return bytes;
        }
        if (data instanceof String) return ((String) data).getBytes(StandardCharsets.UTF_8);
        return new byte[0];
    }

    private JSObject summarizeRecord(NdefRecord record) {
        JSObject item = new JSObject();
        String type = new String(record.getType(), StandardCharsets.UTF_8);
        byte[] payload = record.getPayload();
        String value = "";
        short tnf = record.getTnf();
        if (tnf == NdefRecord.TNF_WELL_KNOWN && Arrays.equals(record.getType(), NdefRecord.RTD_TEXT)) {
            item.put("type", "Text");
            int status = payload.length == 0 ? 0 : payload[0] & 0xff;
            int languageLength = status & 0x3f;
            value = payload.length > languageLength + 1
                ? new String(payload, languageLength + 1, payload.length - languageLength - 1, StandardCharsets.UTF_8)
                : "";
        } else if (tnf == NdefRecord.TNF_WELL_KNOWN && Arrays.equals(record.getType(), NdefRecord.RTD_URI)) {
            item.put("type", "URL");
            String[] prefixes = { "", "http://www.", "https://www.", "http://", "https://", "tel:", "mailto:", "ftp://anonymous:anonymous@", "ftp://ftp.", "ftps://", "sftp://", "smb://", "nfs://", "ftp://", "dav://", "news:", "telnet://", "imap:", "rtsp://", "urn:", "pop:", "sip:", "sips:", "tftp://", "btspp://", "btl2cap://", "btgoep://", "tcpobex://", "irdaobex://", "file://", "urn:epc:id:", "urn:epc:tag:", "urn:epc:pat:", "urn:epc:raw:", "urn:epc:", "urn:nfc:" };
            int prefix = payload.length == 0 ? 0 : payload[0] & 0xff;
            String uriPart = payload.length > 1 ? new String(payload, 1, payload.length - 1, StandardCharsets.UTF_8) : "";
            value = prefix < prefixes.length ? prefixes[prefix] + uriPart : uriPart;
        } else if (tnf == NdefRecord.TNF_ABSOLUTE_URI) {
            item.put("type", "URI");
            value = new String(payload, StandardCharsets.UTF_8);
        } else if (tnf == NdefRecord.TNF_EXTERNAL_TYPE) {
            item.put("type", "External");
            value = type + ":" + new String(payload, StandardCharsets.UTF_8);
        } else {
            item.put("type", type.isEmpty() ? "Record" : type);
            value = new String(payload, StandardCharsets.UTF_8);
        }
        item.put("value", value);
        return item;
    }
}
