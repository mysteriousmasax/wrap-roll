package tz.wrapandroll.pos;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
	@Override
	public void onCreate(Bundle savedInstanceState) {
		registerPlugin(ThermalPrinterPlugin.class);
		registerPlugin(NfcPlugin.class);
		super.onCreate(savedInstanceState);
	}
}
