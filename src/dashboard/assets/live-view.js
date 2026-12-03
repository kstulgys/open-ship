// The live view of the Run page: it opens the WebSocket at /live, draws one card for each conversation with textContent
// only, folds the tool output in <details>, and connects again 2 seconds after a close. The Run page gives the Run name
// and the status badges in the data block "live-view-data" (a JSON script that does not run), because the Content
// Security Policy allows only scripts from the asset route.
(function () {
	var data = JSON.parse(document.getElementById("live-view-data").textContent);
	var name = data.name;
	var looks = data.looks;
	var statusEl = document.getElementById("status");
	var connection = document.getElementById("connection");
	var agentsEl = document.getElementById("agents");
	// The keys of the folds that the person opened, so that a new frame keeps them open.
	var opened = {};
	function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
	function badge(text, variant, dot) { var b = el("span", "badge badge-" + variant); if (dot) b.appendChild(el("span", "badge-dot")); b.appendChild(document.createTextNode(text)); return b; }
	function fold(key, label, text, error) {
		if (!text) { var line = el("p", "message-label", label); if (error) { line.appendChild(document.createTextNode(" ")); line.appendChild(badge("Error", "destructive")); } return line; }
		var d = el("details", "fold");
		var s = el("summary", "", label);
		if (error) { s.appendChild(document.createTextNode(" ")); s.appendChild(badge("Error", "destructive")); }
		d.appendChild(s);
		d.appendChild(el("pre", "code-block", text));
		d.open = opened[key] === true;
		d.addEventListener("toggle", function () { opened[key] = d.open; });
		return d;
	}
	function message(label, text) {
		var m = el("div", "message");
		m.appendChild(el("p", "message-label", label));
		if (text) m.appendChild(el("p", "text-block", text));
		return m;
	}
	function setStatus(status) {
		var look = looks[status] || { word: status, variant: "outline", dot: false };
		statusEl.replaceChildren(badge(look.word, look.variant, look.dot));
	}
	function setConnection(text, variant, dot) {
		connection.className = "badge badge-" + variant;
		connection.replaceChildren();
		if (dot) connection.appendChild(el("span", "badge-dot"));
		connection.appendChild(document.createTextNode(text));
	}
	function render(view) {
		setStatus(view.run.status);
		agentsEl.replaceChildren();
		if (view.agents.length === 0) agentsEl.appendChild(el("p", "muted", "No conversation has started yet."));
		view.agents.forEach(function (a) {
			var box = el("section", "card conversation");
			var header = el("div", "card-header");
			header.appendChild(el("h3", "", a.key || ("Conversation " + a.id)));
			if (a.model) header.appendChild(el("p", "card-description mono", a.model));
			if (a.busy) { var action = el("div", "card-action"); action.appendChild(badge("Working", "outline", true)); header.appendChild(action); }
			box.appendChild(header);
			var content = el("div", "card-content transcript");
			if (a.failure) content.appendChild(el("p", "error-text", "The model stopped: " + a.failure));
			a.messages.forEach(function (m, i) {
				var key = a.id + ":m" + i;
				if (m.role === "user") content.appendChild(fold(key, "Instructions", m.text));
				else if (m.role === "tool") content.appendChild(fold(key, "Tool output: " + (m.tools || []).join(", "), m.text, m.isError));
				else content.appendChild(message("Model" + (m.tools ? " · calls " + m.tools.join(", ") : ""), m.text));
			});
			if (a.streaming) content.appendChild(message("Model · writing now", a.streaming));
			a.tools.forEach(function (t, i) { content.appendChild(fold(a.id + ":t" + i, "Tool " + t.name + " · " + t.status, t.output)); });
			if (content.childNodes.length === 0) content.appendChild(el("p", "muted", "No messages yet."));
			box.appendChild(content);
			agentsEl.appendChild(box);
		});
	}
	function connect() {
		var socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/live?name=" + encodeURIComponent(name));
		socket.onopen = function () { setConnection("Live", "secondary", true); };
		socket.onmessage = function (event) { render(JSON.parse(event.data)); };
		socket.onclose = function () { setConnection("Connecting again", "outline", false); setTimeout(connect, 2000); };
	}
	connect();
})();
