# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

import unittest

from agent_os_bridge import (
    LocalGovernanceBridge,
    wrap_ag2_tool,
    wrap_llamaindex_tool,
    wrap_pydantic_ai_tool,
    wrap_strands_tool,
)


class TestByoaHarnesses(unittest.TestCase):
    def test_all_byoa_wrappers_fail_closed_without_receipt(self) -> None:
        bridge = LocalGovernanceBridge()
        wrappers = [
            wrap_pydantic_ai_tool(bridge, "deploy", lambda args: args),
            wrap_llamaindex_tool(bridge, "write_index", lambda args: args),
            wrap_strands_tool(bridge, "invoke_fn", lambda args: args),
            wrap_ag2_tool(bridge, "send_email", lambda args: args),
        ]
        for fn in wrappers:
            with self.assertRaises(PermissionError):
                fn({"target": "prod"})


if __name__ == "__main__":
    unittest.main()
