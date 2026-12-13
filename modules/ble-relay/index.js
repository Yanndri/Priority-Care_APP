// The native side of the Bluetooth SOS relay. null on iPhone, on the web, and in Expo Go.
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

export default Platform.OS === 'android' ? requireOptionalNativeModule('BleRelay') : null;
