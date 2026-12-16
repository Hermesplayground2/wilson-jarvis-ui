#!/usr/bin/env python3
"""
Alpaca CLI wrapper for Wilson voice interface.
Executes Alpaca CLI commands and returns structured JSON.
"""
import subprocess
import json
import sys
import os
import re

CLI_PATH = r"C:\Users\vikto\AppData\Local\Python\pythoncore-3.14-64\Scripts\alpaca-cli.exe"

def run_cli(args, timeout=30):
    """Run alpaca-cli with given args, return (success, output_dict_or_error)"""
    cmd = [CLI_PATH] + args
    env = os.environ.copy()
    # Add API keys from environment if available
    if 'APCA_API_KEY_ID' in env and 'APCA_API_SECRET_KEY' in env:
        pass  # Already in env
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
        if result.returncode == 0:
            return True, result.stdout.strip()
        else:
            return False, {"error": result.stderr.strip() or result.stdout.strip(), "code": result.returncode}
    except subprocess.TimeoutExpired:
        return False, {"error": "Command timed out", "code": -1}
    except FileNotFoundError:
        return False, {"error": f"CLI not found at {CLI_PATH}", "code": -1}
    except Exception as e:
        return False, {"error": str(e), "code": -1}

def parse_table_output(output):
    """Parse CLI table output into list of dicts"""
    lines = output.strip().split('\n')
    if len(lines) < 3:
        return {"raw": output}
    
    # Find header line (contains │ or |)
    header_idx = -1
    for i, line in enumerate(lines):
        if '│' in line or '|' in line:
            header_idx = i
            break
    
    if header_idx == -1 or header_idx + 1 >= len(lines):
        return {"raw": output}
    
    # Parse header
    header_line = lines[header_idx]
    # Split by │ or |
    parts = [p.strip() for p in re.split(r'[│|]', header_line) if p.strip()]
    
    # Parse data rows
    data = []
    for line in lines[header_idx + 2:]:  # Skip separator line
        if not line.strip() or '─' in line or '└' in line or '┘' in line:
            continue
        row_parts = [p.strip() for p in re.split(r'[│|]', line) if p.strip()]
        if len(row_parts) == len(parts):
            data.append(dict(zip(parts, row_parts)))
    
    return {"table": data, "columns": parts, "count": len(data)}

def parse_key_value_output(output):
    """Parse key: value lines"""
    data = {}
    for line in output.strip().split('\n'):
        if ':' in line:
            key, val = line.split(':', 1)
            data[key.strip()] = val.strip()
    return {"key_value": data} if data else {"raw": output}

# Command mappings for voice interface
COMMANDS = {
    "account": ["trading", "account", "status"],
    "positions": ["trading", "positions", "list"],
    "orders": ["trading", "orders", "list"],
    "quote": lambda symbol: ["data", "stock", "latest", symbol],
    "buy": lambda symbol, qty: ["trading", "orders", "buy", "market", symbol, "--qty", str(qty)],
    "sell": lambda symbol, qty: ["trading", "orders", "sell", "market", symbol, "--qty", str(qty)],
    "clock": ["trading", "clock"],
    "bars": lambda symbol, timeframe="1Min", limit=100: ["data", "stock", "bars", symbol, "--timeframe", timeframe, "--limit", str(limit)],
    "option_chain": lambda symbol, expiration: ["option", "chain", symbol, "--expiration", expiration],
}

def execute_command(cmd_name, *args):
    """Execute a predefined command"""
    if cmd_name not in COMMANDS:
        return {"error": f"Unknown command: {cmd_name}", "available": list(COMMANDS.keys())}
    
    cmd_func = COMMANDS[cmd_name]
    if callable(cmd_func):
        cli_args = cmd_func(*args)
    else:
        cli_args = cmd_func
    
    success, output = run_cli(cli_args)
    if success:
        # Try to parse structured output
        parsed = parse_table_output(output)
        if "table" in parsed:
            return {"success": True, "data": parsed}
        parsed = parse_key_value_output(output)
        if "key_value" in parsed:
            return {"success": True, "data": parsed}
        return {"success": True, "data": {"raw": output}}
    else:
        return {"success": False, **output}

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: alpaca_cli_wrapper.py <command> [args...]", "available": list(COMMANDS.keys())}))
        sys.exit(1)
    
    cmd = sys.argv[1]
    args = sys.argv[2:]
    
    # Handle special commands with variable args
    if cmd == "quote" and args:
        result = execute_command("quote", args[0])
    elif cmd == "buy" and len(args) >= 2:
        result = execute_command("buy", args[0], args[1])
    elif cmd == "sell" and len(args) >= 2:
        result = execute_command("sell", args[0], args[1])
    elif cmd == "bars" and args:
        result = execute_command("bars", args[0], args[1] if len(args) > 1 else "1Min", int(args[2]) if len(args) > 2 else 100)
    elif cmd == "option_chain" and len(args) >= 2:
        result = execute_command("option_chain", args[0], args[1])
    else:
        result = execute_command(cmd, *args)
    
    print(json.dumps(result, indent=2))