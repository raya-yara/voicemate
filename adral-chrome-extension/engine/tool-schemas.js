// Generated for the Chrome Web Store build by scripts/package.mjs: the developer build's
// schemas minus the JavaScript execution tool. Edit the source schemas, not this.
export const ENGINE_TOOLS = [
  {
    "name": "tabs_context_mcp",
    "description": "Get context information about the current MCP tab group. Returns all tab IDs inside the group if it exists. CRITICAL: You must get the context at least once before using other browser automation tools so you know what tabs exist. Each new conversation should create its own new tab (using tabs_create_mcp) rather than reusing existing tabs, unless the user explicitly asks to use an existing tab.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "createIfEmpty": {
          "type": "boolean",
          "description": "Creates a new MCP tab group if none exists, creates a new Window with a new tab group containing an empty tab (which can be used for this conversation). If a MCP tab group already exists, this parameter has no effect."
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "tabs_create_mcp",
    "description": "Creates a new empty tab in the MCP tab group. CRITICAL: You must get the context using tabs_context_mcp at least once before using other browser automation tools so you know what tabs exist.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "tabs_close_mcp",
    "description": "Close one or more tabs in the MCP tab group. The tab is actually removed from the browser — this is the only correct way to close a tab. Do NOT use navigate to 'about:blank' to 'close' a tab; that just navigates the tab to a blank page and leaves it open. Only tabs in the current MCP group can be closed; requests for tabs outside the group are skipped. If you close the last remaining tab, the MCP group window closes and you'll need tabs_context_mcp({ createIfEmpty: true }) to start a new group.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "number",
          "description": "Single tab ID to close. Must be a tab in the current MCP group. Use tabs_context_mcp if you don't have a valid tab ID."
        },
        "tabIds": {
          "type": "array",
          "items": {
            "type": "number"
          },
          "description": "Optional batch form: an array of tab IDs to close in one call. Use either `tabId` or `tabIds`, not both."
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "navigate",
    "description": "Navigate to a URL, or go forward/back in browser history. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "The URL to navigate to. Can be provided with or without protocol (defaults to https://). Use \"forward\" to go forward in history or \"back\" to go back in history."
        },
        "tabId": {
          "type": "number",
          "description": "Tab ID to navigate. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        }
      },
      "required": [
        "url",
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "computer",
    "description": "Use a mouse and keyboard to interact with a web browser, and take screenshots. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.\n* Whenever you intend to click on an element like an icon, you should consult a screenshot to determine the coordinates of the element before moving the cursor.\n* If you tried clicking on a program or link but it failed to load, even after waiting, try adjusting your click location so that the tip of the cursor visually falls on the element that you want to click.\n* Make sure to click any buttons, links, icons, etc with the cursor tip in the center of the element. Don't click boxes on their edges unless asked.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "left_click",
            "right_click",
            "double_click",
            "triple_click",
            "type",
            "screenshot",
            "wait",
            "scroll",
            "key",
            "left_click_drag",
            "zoom",
            "scroll_to",
            "hover"
          ],
          "description": "The action to perform:\n* `left_click`: Click the left mouse button at the specified coordinates.\n* `right_click`: Click the right mouse button at the specified coordinates to open context menus.\n* `double_click`: Double-click the left mouse button at the specified coordinates.\n* `triple_click`: Triple-click the left mouse button at the specified coordinates.\n* `type`: Type a string of text.\n* `screenshot`: Take a screenshot of the screen.\n* `wait`: Wait for a specified number of seconds.\n* `scroll`: Scroll up, down, left, or right at the specified coordinates.\n* `key`: Press a specific keyboard key.\n* `left_click_drag`: Drag from start_coordinate to coordinate.\n* `zoom`: Take a screenshot of a specific region for closer inspection.\n* `scroll_to`: Scroll an element into view using its element reference ID from read_page or find tools.\n* `hover`: Move the mouse cursor to the specified coordinates or element without clicking. Useful for revealing tooltips, dropdown menus, or triggering hover states."
        },
        "tabId": {
          "type": "number",
          "description": "Tab ID to execute the action on. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        },
        "coordinate": {
          "type": "array",
          "items": {
            "type": "number"
          },
          "minItems": 2,
          "maxItems": 2,
          "description": "(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates. Required for `left_click`, `right_click`, `double_click`, `triple_click`, and `scroll`. For `left_click_drag`, this is the end position."
        },
        "duration": {
          "type": "number",
          "minimum": 0,
          "maximum": 30,
          "description": "The number of seconds to wait. Required for `wait`. Maximum 30 seconds."
        },
        "modifiers": {
          "type": "string",
          "description": "Modifier keys for click actions. Supports: \"ctrl\", \"shift\", \"alt\", \"cmd\" (or \"meta\"), \"win\" (or \"windows\"). Can be combined with \"+\" (e.g., \"ctrl+shift\", \"cmd+alt\"). Optional."
        },
        "ref": {
          "type": "string",
          "description": "Element reference ID from read_page or find tools (e.g., \"ref_1\", \"ref_2\", or \"f3:ref_1\" for an element inside iframe frameId 3). Required for `scroll_to` action. Can be used as alternative to `coordinate` for click actions."
        },
        "region": {
          "type": "array",
          "items": {
            "type": "number"
          },
          "minItems": 4,
          "maxItems": 4,
          "description": "(x0, y0, x1, y1): The rectangular region to capture for `zoom`. Coordinates define a rectangle from top-left (x0, y0) to bottom-right (x1, y1) in pixels from the viewport origin. Required for `zoom` action. Useful for inspecting small UI elements like icons, buttons, or text."
        },
        "repeat": {
          "type": "number",
          "minimum": 1,
          "maximum": 100,
          "description": "Number of times to repeat the key sequence. Only applicable for `key` action. Must be a positive integer between 1 and 100. Default is 1. Useful for navigation tasks like pressing arrow keys multiple times."
        },
        "scroll_direction": {
          "type": "string",
          "enum": [
            "up",
            "down",
            "left",
            "right"
          ],
          "description": "The direction to scroll. Required for `scroll`."
        },
        "scroll_amount": {
          "type": "number",
          "minimum": 1,
          "maximum": 10,
          "description": "The number of scroll wheel ticks. Optional for `scroll`, defaults to 3."
        },
        "start_coordinate": {
          "type": "array",
          "items": {
            "type": "number"
          },
          "minItems": 2,
          "maxItems": 2,
          "description": "(x, y): The starting coordinates for `left_click_drag`."
        },
        "text": {
          "type": "string",
          "description": "The text to type (for `type` action) or the key(s) to press (for `key` action). For `key` action: Provide space-separated keys (e.g., \"Backspace Backspace Delete\"). Supports keyboard shortcuts using the platform's modifier key (use \"cmd\" on Mac, \"ctrl\" on Windows/Linux, e.g., \"cmd+a\" or \"ctrl+a\" for select all)."
        }
      },
      "required": [
        "action",
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "find",
    "description": "Find elements on the page using natural language. Can search for elements by their purpose (e.g., \"search bar\", \"login button\") or by text content (e.g., \"organic mango product\"). Returns up to 20 matching elements with references that can be used with other tools. If more than 20 matches exist, you'll be notified to use a more specific query. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Natural language description of what to find (e.g., \"search bar\", \"add to cart button\", \"product title containing organic\")"
        },
        "tabId": {
          "type": "number",
          "description": "Tab ID to search in. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        }
      },
      "required": [
        "query",
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "form_input",
    "description": "Set values in form elements using element reference ID from the read_page tool. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "ref": {
          "type": "string",
          "description": "Element reference ID from the read_page tool (e.g., \"ref_1\", \"ref_2\", or \"f3:ref_1\" inside an iframe)"
        },
        "value": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "boolean"
            },
            {
              "type": "number"
            }
          ],
          "description": "The value to set. For checkboxes use boolean, for selects use option value or text, for other inputs use appropriate string/number"
        },
        "tabId": {
          "type": "number",
          "description": "Tab ID to set form value in. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        }
      },
      "required": [
        "ref",
        "value",
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "get_page_text",
    "description": "Extract raw text content from the page, prioritizing article content. Ideal for reading articles, blog posts, or other text-heavy pages. Returns plain text without HTML formatting. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "number",
          "description": "Tab ID to extract text from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        }
      },
      "required": [
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "read_console_messages",
    "description": "Read browser console messages (console.log, console.error, console.warn, etc.) from a specific tab. Useful for debugging JavaScript errors, viewing application logs, or understanding what's happening in the browser console. Returns console messages from the current domain only. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs. IMPORTANT: Always provide a pattern to filter messages - without a pattern, you may get too many irrelevant messages.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "number",
          "description": "Tab ID to read console messages from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        },
        "pattern": {
          "type": "string",
          "description": "Regex pattern to filter console messages. Only messages matching this pattern will be returned (e.g., 'error|warning' to find errors and warnings, 'MyApp' to filter app-specific logs). You should always provide a pattern to avoid getting too many irrelevant messages."
        },
        "limit": {
          "type": "number",
          "description": "Maximum number of messages to return. Defaults to 100. Increase only if you need more results."
        },
        "onlyErrors": {
          "type": "boolean",
          "description": "If true, only return error and exception messages. Default is false (return all message types)."
        },
        "clear": {
          "type": "boolean",
          "description": "If true, clear the console messages after reading to avoid duplicates on subsequent calls. Default is false."
        }
      },
      "required": [
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "read_network_requests",
    "description": "Read HTTP network requests (XHR, Fetch, documents, images, etc.) from a specific tab. Useful for debugging API calls, monitoring network activity, or understanding what requests a page is making. Returns all network requests made by the current page, including cross-origin requests. Requests are automatically cleared when the page navigates to a different domain. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "number",
          "description": "Tab ID to read network requests from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        },
        "urlPattern": {
          "type": "string",
          "description": "Optional URL pattern to filter requests. Only requests whose URL contains this string will be returned (e.g., '/api/' to filter API calls, 'example.com' to filter by domain)."
        },
        "limit": {
          "type": "number",
          "description": "Maximum number of requests to return. Defaults to 100. Increase only if you need more results."
        },
        "clear": {
          "type": "boolean",
          "description": "If true, clear the network requests after reading to avoid duplicates on subsequent calls. Default is false."
        }
      },
      "required": [
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "read_page",
    "description": "Get an accessibility tree representation of elements on the page, including iframes (legacy framed portals). Top-frame refs look like ref_12; iframe refs look like f3:ref_12. By default returns all elements including non-visible ones. Output is limited to 50000 characters by default. If the output exceeds this limit, you will receive an error asking you to specify a smaller depth or focus on a specific element using ref_id. Optionally filter for only interactive elements. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "number",
          "description": "Tab ID to read from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        },
        "filter": {
          "type": "string",
          "enum": [
            "interactive",
            "all"
          ],
          "description": "Filter elements: \"interactive\" for buttons/links/inputs only, \"all\" for all elements including non-visible ones (default: all elements)"
        },
        "depth": {
          "type": "number",
          "description": "Maximum depth of the tree to traverse (default: 15). Use a smaller depth if output is too large."
        },
        "ref_id": {
          "type": "string",
          "description": "Reference ID of a parent element to read. Will return the specified element and all its children. Use this to focus on a specific part of the page when output is too large."
        },
        "max_chars": {
          "type": "number",
          "description": "Maximum characters for output (default: 50000). Set to a higher value if your client can handle large outputs."
        }
      },
      "required": [
        "tabId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "resize_window",
    "description": "Resize the current browser window to specified dimensions. Useful for testing responsive designs or setting up specific screen sizes. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "width": {
          "type": "number",
          "description": "Target window width in pixels"
        },
        "height": {
          "type": "number",
          "description": "Target window height in pixels"
        },
        "tabId": {
          "type": "number",
          "description": "Tab ID to get the window for. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID."
        }
      },
      "required": [
        "width",
        "height",
        "tabId"
      ],
      "additionalProperties": false
    }
  }
];
