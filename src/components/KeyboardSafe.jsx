// Keeps text boxes above the on-screen keyboard.
// Android (edge-to-edge since Expo SDK 54) no longer shrinks the screen when the keyboard opens,
// so a box near the bottom ends up hidden behind it. This adds padding the size of the keyboard
// on both Android and iOS. Wrap a screen's ScrollView, or use it as a modal's backdrop
// (pass the backdrop style; it already has flex: 1).
import React from 'react';
import { KeyboardAvoidingView } from 'react-native';

export default function KeyboardSafe({ children, style, offset = 0 }) {
  return (
    <KeyboardAvoidingView style={[{ flex: 1 }, style]} behavior="padding" keyboardVerticalOffset={offset}>
      {children}
    </KeyboardAvoidingView>
  );
}
