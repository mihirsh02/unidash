# shellcheck shell=bash
# UniDash activity: log each line typed at an interactive shell to the
# journal (authpriv, tag unidash-cmd), where the UniDash agent reads it for
# the server's Activity panel. Written by `unidash-agent install --activity`,
# removed by --no-activity or uninstall.
#
# This is a courtesy record, not an audit trail: a user can unset
# PROMPT_COMMAND, use a shell that does not read this file, or run commands
# in a way the shell never sees. sh and dash get nothing.

if [ -n "$BASH_VERSION" ]; then
    case $- in *i*)
        # The history entry's number moves once per line entered, so a
        # redrawn prompt is told apart from a new line. The first prompt only
        # takes note: bash loads the history file after this one is read, and
        # the last command of the previous session is not this session's.
        __unidash_n=
        __unidash_cmd() {
            local entry num line tty
            entry=$(HISTTIMEFORMAT='' history 1)
            num=${entry%%[!0-9 ]*}
            num=${num// /}
            if [ -z "$__unidash_n" ]; then
                __unidash_n=$num
            elif [ "$num" != "$__unidash_n" ]; then
                __unidash_n=$num
                line=${entry#*"$num"}
                line=${line#"${line%%[![:space:]]*}"}
                tty=$(tty 2>/dev/null) || tty=-
                [ -n "$line" ] && logger -p authpriv.info -t unidash-cmd -- "${USER:-$(id -un)} $tty $PWD: $line"
            fi
        }
        PROMPT_COMMAND="__unidash_cmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
    ;; esac
elif [ -n "$ZSH_VERSION" ]; then
    __unidash_n=
    __unidash_cmd() {
        local num line tty
        num=$HISTCMD
        if [ -z "$__unidash_n" ]; then
            __unidash_n=$num
        elif [ "$num" != "$__unidash_n" ]; then
            __unidash_n=$num
            line=$(fc -ln -1 2>/dev/null)
            line=${line#"${line%%[![:space:]]*}"}
            tty=$(tty 2>/dev/null) || tty=-
            [ -n "$line" ] && logger -p authpriv.info -t unidash-cmd -- "${USER:-$(id -un)} $tty $PWD: $line"
        fi
    }
    precmd_functions+=(__unidash_cmd)
fi
