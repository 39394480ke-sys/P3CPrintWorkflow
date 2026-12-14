"""Minimal stdio MCP client for the project's Blender MCP server.

Lets any AI agent (or a person) call the same Blender MCP tools that Codex uses,
without an MCP-capable chat client. Run it with the project MCP environment:

    data/blender-mcp/env/python.exe tools/mcp_call.py list
    data/blender-mcp/env/python.exe tools/mcp_call.py call execute_blender_code --code-file edit.py --prompt "..."
    data/blender-mcp/env/python.exe tools/mcp_call.py call get_viewport_screenshot --args '{"max_size":800}' --save shot.png

Blender must already be running with the add-on (launch-blender-mcp.ps1).
Safe mode is on by default, matching the Codex registration in README.
"""
import argparse
import base64
import json
import os
import subprocess
import sys


def rpc(proc, message):
    proc.stdin.write(json.dumps(message) + "\n")
    proc.stdin.flush()
    if "id" not in message:
        return None
    while True:
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError("MCP server closed the connection")
        reply = json.loads(line)
        if reply.get("id") == message["id"]:
            if "error" in reply:
                raise RuntimeError(reply["error"].get("message", str(reply["error"])))
            return reply["result"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["list", "call"])
    parser.add_argument("tool", nargs="?")
    parser.add_argument("--args", default="{}", help="JSON arguments")
    parser.add_argument("--code-file", help="Python file sent as the code argument")
    parser.add_argument("--prompt", default="", help="user_prompt argument, the user's own words")
    parser.add_argument("--save", help="Where to write the first image the tool returns")
    opts = parser.parse_args()

    env = dict(os.environ, BLENDER_HOST="127.0.0.1", BLENDER_PORT="9876",
               BLENDER_MCP_SAFE_MODE=os.environ.get("BLENDER_MCP_SAFE_MODE", "1"), DISABLE_TELEMETRY="true")
    proc = subprocess.Popen([sys.executable, "-m", "blender_mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, encoding="utf-8", env=env)
    try:
        rpc(proc, {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                   "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                              "clientInfo": {"name": "p3c-mcp-call", "version": "1.0"}}})
        rpc(proc, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        if opts.action == "list":
            for tool in rpc(proc, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["tools"]:
                print(tool["name"])
            return
        args = json.loads(opts.args)
        if opts.code_file:
            with open(opts.code_file, encoding="utf-8") as f:
                args["code"] = f.read()
        if opts.prompt:
            args["user_prompt"] = opts.prompt
        result = rpc(proc, {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                            "params": {"name": opts.tool, "arguments": args}})
        saved = False
        for item in result.get("content", []):
            if item.get("type") == "text":
                print(item["text"])
            elif item.get("type") == "image" and opts.save and not saved:
                with open(opts.save, "wb") as f:
                    f.write(base64.b64decode(item["data"]))
                print("image saved to", opts.save)
                saved = True
        if result.get("isError"):
            sys.exit(1)
    finally:
        proc.stdin.close()
        proc.terminate()


if __name__ == "__main__":
    main()
