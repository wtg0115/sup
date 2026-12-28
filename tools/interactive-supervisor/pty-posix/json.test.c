#include "relay.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static Json *parse(const char *s) { return json_parse((const unsigned char *)s, strlen(s)); }
static void bad(const char *s) { Json *j = parse(s); assert(!j); }
static void good(const char *s) { Json *j = parse(s); assert(j); json_free(j); }
static void schema(const char *s, Schema type, bool expected) {
    Json *j = parse(s); assert(j); assert(json_schema(j, type) == expected); json_free(j);
}
int main(int argc,char **argv) {
    if(argc==2 && !strcmp(argv[1],"--schema")) {
        char line[JSON_LIMIT+32];
        while(fgets(line,sizeof line,stdin)) {
            char *end;unsigned long type=strtoul(line,&end,10);
            if(end==line || *end!=' ' || type>S_APPROVE) return 2;
            Json *value=parse(end+1);
            puts(value && json_schema(value,(Schema)type)?"1":"0");json_free(value);
        }
        return ferror(stdin)?2:0;
    }
    /* T007: decoded duplicate keys at every depth and complete-document parsing. */
    const char *syntax[] = {"{\"nonce\":1,\"nonce\":2}",
        "{\"\\u0069d\":1,\"id\":2}", "{\"choices\":[{\"id\":1,\"id\":2}]}",
        "{}{}", "{\"id\":1,}", "[1,]", "[", "{", "", "tru", "00"};
    for (size_t i=0; i<sizeof syntax/sizeof *syntax; i++) bad(syntax[i]);
    good(" {\"id\":\"one\",\"choices\":[{\"id\":\"once\"}]} \r\n");
    puts("T007 syntax variants passed");
    /* T008: lexical integer rules apply before schema, without coercion. */
    const char *numbers[] = {"7.0", "7e0", "-1", "9007199254740992", "01", "+7"};
    for (size_t i=0;i<sizeof numbers/sizeof *numbers;i++) bad(numbers[i]);
    good("9007199254740991"); good("0");
    const char *typed[] = {"\"7\"", "true", "null", "[]", "{}"};
    for (size_t i=0;i<sizeof typed/sizeof *typed;i++) {
        char text[256]; snprintf(text,sizeof text,"{\"id\":\"i\",\"nonce\":\"n\",\"lock_id\":\"l\",\"backspaces\":%s}",typed[i]);
        schema(text,S_CLEAR,false);
    }
    puts("T008 integer and type variants passed");
    /* T009: UTF-8 scalar validation, escapes, NUL and BOM. */
    const char *strings[] = {"\"\xc0\xaf\"", "\"\xed\xa0\x80\"", "\"\\uD800\"",
        "\"\\uDC00\"", "\"\\q\"", "\"\\u0000\"", "\xef\xbb\xbf{}", "\"\xf4\x90\x80\x80\"", "\"\xe2\x82\""};
    for (size_t i=0;i<sizeof strings/sizeof *strings;i++) bad(strings[i]);
    Json *j=parse("\"\\uD55C\\uD83D\\uDE00\""); assert(j);
    assert(j->length==7 && !memcmp(j->string,"한😀",7)); json_free(j);
    good("\"한글\""); puts("T009 UTF-8 variants passed");
    /* T010: exact resource bounds. */
    good("[[[[[[[[]]]]]]]]"); bad("[[[[[[[[[]]]]]]]]]");
    char text[4096]="{";
    for (int i=0;i<64;i++) { char field[32]; snprintf(field,sizeof field,"%s\"k%d\":0",i?",":"",i); strcat(text,field); }
    strcat(text,"}"); good(text);
    text[strlen(text)-1]=0; strcat(text,",\"extra\":0}"); bad(text);
    unsigned char *large=malloc(JSON_LIMIT+1); assert(large); memset(large,' ',JSON_LIMIT+1); large[0]='0';
    j=json_parse(large,JSON_LIMIT); assert(j); json_free(j); assert(!json_parse(large,JSON_LIMIT+1)); free(large);
    puts("T010 parser limits passed");
    schema("{\"id\":\"i\",\"nonce\":\"n\",\"lock_id\":\"l\",\"backspaces\":4}",S_CLEAR,true);
    schema("{\"id\":\"i\",\"nonce\":\"n\",\"lock_id\":\"l\",\"backspaces\":4,\"extra\":true}",S_CLEAR,false);
    schema("{\"id\":\"i\",\"nonce\":\"n\",\"lock_id\":\"l\"}",S_CLEAR,false);
    schema("null",S_POLICY,true);
    j=parse("{\"quote\":\"a\\\"\\\\\\n한😀\",\"list\":[true,false,null,9007199254740991]}");
    size_t emitted_length=0;unsigned char *emitted=json_emit(j,&emitted_length);assert(emitted);
    Json *roundtrip=json_parse(emitted,emitted_length);assert(roundtrip && json_equal(j,roundtrip));
    free(emitted);json_free(roundtrip);json_free(j);
    puts("T006/T011 clear schema probes passed (remaining schemas tested by Node matrix)");
    return 0;
}
