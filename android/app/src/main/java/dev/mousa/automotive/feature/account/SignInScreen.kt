package dev.mousa.automotive.feature.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.AutofillNode
import androidx.compose.ui.autofill.AutofillType
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalAutofill
import androidx.compose.ui.platform.LocalAutofillTree
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.launch

@OptIn(ExperimentalComposeUiApi::class)
/** The web's sign-in page: server address, email (or username) + password, or a pasted device/server token. */
@Composable
fun SignInScreen() {
    val container = LocalContainer.current
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    var serverUrl by remember { mutableStateOf(container.settings.serverUrl) }
    var identifier by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var useToken by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // what the server says about itself: the MOUSA_TOKEN gate (tokenAccepted) and sign-up
    var tokenGate by remember { mutableStateOf(false) }
    var signUpOpen by remember { mutableStateOf(false) }

    // ask the server who it is whenever the address settles (open endpoint, no credentials)
    LaunchedEffect(serverUrl) {
        kotlinx.coroutines.delay(500)
        container.settings.serverUrl = serverUrl
        runCatching { container.api.me() }.onSuccess {
            tokenGate = !it.tokenAccepted
            signUpOpen = it.signUpEnabled
            if (!it.tokenAccepted) useToken = true
        }
    }

    fun messageOf(t: Throwable): String = when (t) {
        is ApiException -> t.message
        else -> "Can't reach the server — check the address and that Tailscale is on."
    }

    fun signIn() {
        if (busy) return
        if (!useToken && (identifier.isBlank() || password.isEmpty())) {
            Toasts.show("Enter your email or username and password")
            return
        }
        if (useToken && token.isBlank()) {
            Toasts.show("Paste the token first")
            return
        }
        busy = true
        error = null
        scope.launch {
            try {
                container.settings.serverUrl = serverUrl
                if (useToken) {
                    container.saveCredentials(serverUrl, token)
                } else {
                    val issued = container.api.signInWithEmail(identifier, password, container.settings.deviceName)
                    container.saveCredentials(serverUrl, issued)
                }
                Toasts.show("Signed in")
            } catch (t: Throwable) {
                error = messageOf(t)
            } finally {
                busy = false
            }
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(Dims.gutter),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("mousa", style = MaterialTheme.typography.titleMedium, color = MousaAccent)
        Text("Sign in", style = MaterialTheme.typography.displaySmall)
        Text(
            "Sign in to listen. Your playlists, queue and history live with your account.",
            style = MaterialTheme.typography.bodyMedium,
            color = MousaTextDim,
            modifier = Modifier.padding(vertical = 12.dp),
        )
        OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it },
            label = { Text("Server address") },
            placeholder = { Text("https://music.cloud-np.eu") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
            keyboardActions = KeyboardActions(onNext = { focus.moveFocus(FocusDirection.Down) }),
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        if (!useToken) {
            OutlinedTextField(
                value = identifier,
                onValueChange = { identifier = it },
                label = { Text("Email or username") },
                placeholder = { Text("you@example.com or mike48") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
                keyboardActions = KeyboardActions(onNext = { focus.moveFocus(FocusDirection.Down) }),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp)
                    .autofill(listOf(AutofillType.Username, AutofillType.EmailAddress)) { identifier = it },
            )
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                label = { Text("Password") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { signIn() }),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp)
                    .autofill(listOf(AutofillType.Password)) { password = it },
            )
        } else {
            Text(
                if (tokenGate) {
                    "This server is protected by an access token. Paste it once — this app keeps it."
                } else {
                    "A device token (web app: account → Car access → Create token), or the server token."
                },
                style = MaterialTheme.typography.bodySmall,
                color = MousaTextDim,
                modifier = Modifier.padding(bottom = 8.dp),
            )
            OutlinedTextField(
                value = token,
                onValueChange = { token = it },
                label = { Text("Token") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { signIn() }),
                modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
            )
        }
        error?.let {
            Text(it, color = MousaDanger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(bottom = 12.dp))
        }
        Button(
            onClick = { signIn() },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
        ) {
            Text(if (busy) "Signing in…" else if (useToken) "Save & connect" else "Sign in")
        }
        TextButton(onClick = { useToken = !useToken; error = null }) {
            Text(if (useToken) "Sign in with email or username instead" else "Use a device token instead", color = MousaAccent)
        }
        if (!useToken) {
            Text(
                if (signUpOpen) "No account yet? Ask the owner, or create one on the web app." else "No account yet? Ask the owner for an account.",
                style = MaterialTheme.typography.bodySmall,
                color = MousaTextDim,
            )
        }
    }
}

/**
 * Lets the system's password manager fill a field (the web form's autocomplete="username" /
 * "current-password"). This Compose version keeps `contentType` semantics internal, so it
 * is the AutofillNode way: the field registers itself and asks while it has focus.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun Modifier.autofill(types: List<AutofillType>, onFill: (String) -> Unit): Modifier {
    val autofill = LocalAutofill.current
    val tree = LocalAutofillTree.current
    val node = remember { AutofillNode(autofillTypes = types, onFill = onFill) }
    tree += node
    return this
        .onGloballyPositioned { node.boundingBox = it.boundsInWindow() }
        .onFocusChanged {
            if (it.isFocused) autofill?.requestAutofillForNode(node) else autofill?.cancelAutofillForNode(node)
        }
}
